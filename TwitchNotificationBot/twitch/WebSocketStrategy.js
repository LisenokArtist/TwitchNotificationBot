const { ObservationStrategy } = require('./ObservationStrategy');
const { TwitchError } = require('./TwitchError');
const { assertPreviewRefresh } = require('./observationSettings');
const { restoreLiveSet } = require('./liveState');
const { retryDelayMs, retryDelayMinutes, MINUTE_MS } = require('./retryDelay');
/** @typedef {import('../domain/twitch/TwitchApiModels').StreamResponse} StreamResponse */
/** @typedef {import('../ports/StreamObserver').StreamObserver} StreamObserver */
/** @typedef {import('./TwitchClient').TwitchClient} TwitchClient */
/** @typedef {import('./TwitchClient').TwitchUser} TwitchUser */

const DEFAULT_URL = 'wss://eventsub.wss.twitch.tv/ws';
const WELCOME_TIMEOUT_MS = 10 * 1000;
const STATUS_MS = 5 * 60 * 1000;
const KEEPALIVE_GRACE_SECONDS = 10;

/**
 * Минимальный сокет: слушаем сообщения и закрываем соединение.
 * На сокет ничего не отправляем. Ответ на протокольный ping даёт сам runtime.
 * @typedef {object} SocketLike
 * @property {(type: string, listener: (event: { data?: unknown }) => void) => void} addEventListener
 * @property {() => void} close
 */

/**
 * @typedef {new (url: string) => SocketLike} SocketConstructor
 */

/**
 * @typedef {object} WebSocketStrategyOptions
 * @property {SocketConstructor} [WebSocket]
 * @property {string} [url]
 * @property {number} [previewRefreshMinutes]
 * @property {() => number} [now]
 * @property {() => import('./liveState').LiveRecord[]} [restored]
 * @property {(fn: () => void, ms: number) => () => void} [schedule]
 */

/**
 * EventSub через исходящий WebSocket.
 * Подписка с ключом приложения создаётся на conduit, а сокет становится его shard.
 * Прямой транспорт websocket Twitch открывает только пользовательским токеном, его здесь нет.
 * Смена названия или игры и долгая пауза без изменений дают одно и то же обновление.
 * stream.online приходит только в момент старта эфира, поэтому уже идущие стримы читаются из Helix один раз после подписки.
 * Если данные перестают приходить, уведомления замолкают, а опрос повторяется всё реже, но не реже раза в 5 минут.
 */
class WebSocketStrategy extends ObservationStrategy {
    /**
     * @param {TwitchClient} client
     * @param {WebSocketStrategyOptions} [options]
     */
    constructor(client, options) {
        super();
        const previewRefreshMinutes = assertPreviewRefresh(options?.previewRefreshMinutes ?? 10);
        /** @type {TwitchClient} */
        this.#client = client;
        /** @type {SocketConstructor | null} */
        this.#Socket = options?.WebSocket ?? null;
        /** @type {string} */
        this.#url = options?.url ?? DEFAULT_URL;
        /** @type {number} */
        this.#previewRefreshMs = previewRefreshMinutes * MINUTE_MS;
        /** @type {() => number} */
        this.#now = options?.now ?? Date.now;
        /** @type {() => import('./liveState').LiveRecord[] | undefined} */
        this.#restored = options?.restored;
        /** @type {(fn: () => void, ms: number) => () => void} */
        this.#schedule = options?.schedule ?? defaultSchedule;
    }

    /** @type {TwitchClient} */
    #client;
    /** @type {SocketConstructor | null} */
    #Socket;
    /** @type {string} */
    #url;
    /** @type {number} */
    #previewRefreshMs;
    /** @type {() => number} */
    #now;
    /** @type {(() => import('./liveState').LiveRecord[]) | undefined} */
    #restored;
    /** @type {(fn: () => void, ms: number) => () => void} */
    #schedule;
    /** @type {ReturnType<typeof setInterval> | null} */
    #previewTimer = null;
    /** @type {Map<string, number>} */
    #shownAt = new Map();
    /** @type {boolean} */
    #running = false;
    /** @type {boolean} */
    #connecting = false;
    /** @type {boolean} */
    #subscribed = false;
    /** @type {boolean} */
    #linked = false;
    /** @type {number} */
    #failures = 0;
    /** @type {boolean} */
    #dropping = false;
    /** @type {(() => void) | null} */
    #retryCancel = null;
    /** @type {ReturnType<typeof setInterval> | null} */
    #statusTimer = null;
    /** @type {number} */
    #keepaliveSeconds = 10;
    /** @type {ReturnType<typeof setTimeout> | null} */
    #keepalive = null;
    /** @type {StreamObserver | null} */
    #observer = null;
    /** @type {SocketLike | null} */
    #socket = null;
    /** @type {string} */
    #conduitId = '';
    /** @type {string[]} */
    #logins = [];
    /** @type {TwitchUser[]} */
    #users = [];
    /** @type {Map<string, StreamResponse>} */
    #live = new Map();

    /**
     * Свежие данные Twitch уже есть. Пока связь потеряна, чаты молчат.
     * @returns {boolean}
     */
    notificationsEnabled() {
        return this.#linked;
    }

    /**
     * Подключает сокет, привязывает его к conduit и подписывается на каналы.
     * @param {string[]} logins
     * @param {StreamObserver | null} observer
     * @returns {Promise<void>}
     */
    async start(logins, observer) {
        if (this.#running) {
            this.#observer = observer;
            return;
        }

        this.#observer = observer;
        this.#logins = logins.slice();
        restoreLiveSet(logins, this.#restored, this.#live, this.#shownAt);
        this.#running = true;
        this.#armStatus();
        try {
            await this.#prepareUsers();
            await this.#open(this.#url, true);
            const snapshot = await this.#syncLive();
            if (!this.#running) {
                return;
            }
            if (!snapshot) {
                this.#pauseForRetry('опрос Helix не выполнен');
                return;
            }
            this.#linked = true;
            this.#failures = 0;
            this.#startPreviewTimer();
            console.log('Twitch: подключен, уведомления идут.');
        } catch (error) {
            if (!this.#running) {
                return;
            }
            const message = error instanceof Error ? error.message : String(error);
            if (message.includes('не нашёл указанные каналы')) {
                await this.stop();
                throw error;
            }
            this.#pauseForRetry(message);
        }
    }

    /**
     * Закрывает сокет. Подписки conduit при этом остаются у Twitch.
     * @returns {Promise<void>}
     */
    async stop() {
        this.#running = false;
        this.#linked = false;
        this.#cancelRetry();
        this.#clearKeepalive();
        this.#clearPreviewTimer();
        this.#clearStatus();
        this.#dropSocket();
    }

    /**
     * @param {string} url
     * @param {boolean} subscribe
     * @returns {Promise<void>}
     */
    async #open(url, subscribe) {
        if (!this.#running || this.#connecting) {
            return;
        }

        this.#connecting = true;
        this.#clearKeepalive();
        const Socket = this.#socketConstructor();
        const socket = new Socket(url);
        const previous = this.#socket;
        this.#socket = socket;
        try {
            await this.#waitWelcome(socket, subscribe);
            if (previous && previous !== socket) {
                this.#dropping = true;
                previous.close();
                this.#dropping = false;
            }
        } catch (error) {
            if (this.#socket === socket) {
                this.#socket = previous;
            }
            this.#dropping = true;
            socket.close();
            this.#dropping = false;
            throw error;
        } finally {
            this.#connecting = false;
        }
    }

    /**
     * @param {SocketLike} socket
     * @param {boolean} subscribe
     * @returns {Promise<void>}
     */
    #waitWelcome(socket, subscribe) {
        return new Promise((resolve, reject) => {
            let settled = false;
            /** @type {ReturnType<typeof setTimeout> | null} */
            let timer = null;

            /**
             * @param {Error} [error]
             */
            const settle = (error) => {
                if (settled) {
                    return;
                }

                settled = true;
                if (timer !== null) {
                    clearTimeout(timer);
                }
                if (error) {
                    reject(error);
                } else {
                    resolve();
                }
            };

            timer = setTimeout(() => {
                settle(new TwitchError('Twitch не прислал session_welcome'));
            }, WELCOME_TIMEOUT_MS);

            socket.addEventListener('message', (event) => {
                void this.#onMessage(socket, event.data, subscribe, settle);
            });
            socket.addEventListener('close', () => {
                if (!settled) {
                    settle(new TwitchError('WebSocket закрыт до session_welcome'));
                    return;
                }

                if (this.#socket === socket && this.#running && !this.#connecting && !this.#dropping) {
                    this.#pauseForRetry('соединение закрыто');
                }
            });
        });
    }

    /**
     * @param {SocketLike} socket
     * @param {unknown} data
     * @param {boolean} subscribe
     * @param {(error?: Error) => void} settle
     * @returns {Promise<void>}
     */
    async #onMessage(socket, data, subscribe, settle) {
        if (this.#socket !== socket || !this.#running) {
            return;
        }

        const message = await parseMessage(data);
        if (!message) {
            return;
        }

        const type = textField(message.metadata, 'message_type');
        const session = asRecord(message.payload.session);
        const seconds = session.keepalive_timeout_seconds;
        if (typeof seconds === 'number' && seconds > 0) {
            this.#keepaliveSeconds = seconds;
        }
        if (type !== 'session_reconnect') {
            this.#armKeepalive(this.#keepaliveSeconds);
        }

        if (type === 'session_keepalive') {
            return;
        }

        if (type === 'session_welcome') {
            const sessionId = typeof session.id === 'string' ? session.id : '';
            if (sessionId.length === 0) {
                settle(new TwitchError('Twitch не прислал идентификатор сессии'));
                return;
            }

            try {
                await this.#client.bindConduitShard(this.#conduitId, sessionId);
                if (subscribe && !this.#subscribed) {
                    await this.#subscribeAll();
                    this.#subscribed = true;
                }
                settle();
            } catch (error) {
                settle(error instanceof Error ? error : new TwitchError(String(error)));
            }
            return;
        }

        if (type === 'session_reconnect') {
            const next = typeof session.reconnect_url === 'string' ? session.reconnect_url : '';
            if (next.length > 0) {
                void this.#open(next, false).catch((error) => {
                    const reason = error instanceof Error ? error.message : 'reconnect';
                    this.#pauseForRetry(reason);
                });
            }
            return;
        }

        if (type === 'notification') {
            await this.#onNotification(message);
        }
    }

    /**
     * @returns {Promise<void>}
     */
    async #subscribeAll() {
        /** @type {[string, string][]} */
        const topics = [
            ['stream.online', '1'],
            ['stream.offline', '1'],
            ['channel.update', '2']
        ];
        for (const user of this.#users) {
            for (const [type, version] of topics) {
                await this.#client.subscribeConduit(type, version, user.id, this.#conduitId);
            }
        }
    }

    /**
     * Сообщает о стримах, которые уже идут. Подписка EventSub их сама не присылает.
     * @returns {Promise<boolean>}
     */
    async #syncLive() {
        if (!this.#running) {
            return false;
        }

        const logins = this.#users.map(user => user.login);
        if (logins.length === 0) {
            return false;
        }

        try {
            const statuses = await this.#client.getStreamStatuses(logins);
            if (!this.#running) {
                return false;
            }

            this.#applySnapshot(statuses);
            const live = statuses.filter(status => status.isLive).length;
            console.log(`В эфире сейчас ${live} из ${logins.length}`);
            return true;
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            console.log(`Текущие стримы не получены: ${message}`);
            return false;
        }
    }

    /**
     * @param {import('./TwitchClient').StreamStatus[]} statuses
     */
    #applySnapshot(statuses) {
        /** @type {StreamResponse[]} */
        const started = [];
        /** @type {StreamResponse[]} */
        const updated = [];
        /** @type {StreamResponse[]} */
        const ended = [];
        const seen = new Set();

        for (const status of statuses) {
            const key = status.login.toLowerCase();
            seen.add(key);
            const previous = this.#live.get(key);
            if (status.isLive && status.stream) {
                const changed = previous ? !sameStream(previous, status.stream) : false;
                if (!previous) {
                    this.#remember(key, status.stream);
                    started.push(status.stream);
                } else if (changed || this.#previewIsDue(key)) {
                    this.#remember(key, status.stream);
                    updated.push(status.stream);
                }
            } else if (previous) {
                this.#forget(key);
                ended.push(previous);
            }
        }

        for (const [key, stream] of [...this.#live]) {
            if (seen.has(key)) {
                continue;
            }

            this.#forget(key);
            ended.push(stream);
        }

        this.#emitStarted(started);
        this.#emitUpdated(updated);
        this.#emitEnded(ended);
    }

    /**
     * @param {string} key
     * @param {StreamResponse} stream
     */
    #remember(key, stream) {
        this.#live.set(key, stream);
        this.#shownAt.set(key, this.#now());
    }

    /**
     * @param {string} key
     */
    #forget(key) {
        this.#live.delete(key);
        this.#shownAt.delete(key);
    }

    /**
     * @param {string} key
     * @returns {boolean}
     */
    #previewIsDue(key) {
        const shownAt = this.#shownAt.get(key);
        if (shownAt === undefined) {
            return true;
        }

        return this.#now() - shownAt >= this.#previewRefreshMs;
    }

    /**
     * @param {EventSubMessage} message
     * @returns {Promise<void>}
     */
    async #onNotification(message) {
        const declared = textField(message.metadata, 'subscription_type');
        const nested = textField(asRecord(message.payload.subscription), 'type');
        const type = declared || nested;
        const event = asRecord(message.payload.event);
        if (Object.keys(event).length === 0) {
            return;
        }

        if (type === 'stream.online') {
            await this.#onOnline(event);
            return;
        }
        if (type === 'stream.offline') {
            this.#onOffline(event);
            return;
        }
        if (type === 'channel.update') {
            this.#onUpdated(event);
        }
    }

    /**
     * @param {Record<string, unknown>} event
     * @returns {Promise<void>}
     */
    async #onOnline(event) {
        const login = textField(event, 'broadcaster_user_login');
        if (login.length === 0 || !this.#running) {
            return;
        }

        /** @type {StreamResponse|null} */
        let stream = null;
        try {
            const status = await this.#client.getStreamStatus(login);
            stream = status.stream;
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            console.log(`Статус стрима ${login} не получен: ${message}`);
        }

        if (!this.#running) {
            return;
        }

        const ready = stream ?? blankStream(event);
        const key = login.toLowerCase();
        const previous = this.#live.get(key);
        this.#live.set(key, ready);
        this.#shownAt.set(key, this.#now());
        // Повторный online для уже известного эфира не создаёт второе сообщение.
        if (previous) {
            if (!sameStream(previous, ready)) {
                this.#emitUpdated([ready]);
            }
            return;
        }

        this.#emitStarted([ready]);
    }

    /**
     * @param {Record<string, unknown>} event
     */
    #onOffline(event) {
        const login = textField(event, 'broadcaster_user_login');
        if (login.length === 0 || !this.#running) {
            return;
        }

        const key = login.toLowerCase();
        const stream = this.#live.get(key) ?? blankStream(event);
        this.#live.delete(key);
        this.#shownAt.delete(key);
        this.#emitEnded([stream]);
    }

    /**
     * @param {Record<string, unknown>} event
     */
    #onUpdated(event) {
        const login = textField(event, 'broadcaster_user_login');
        const previous = this.#live.get(login.toLowerCase());
        if (!previous || !this.#running) {
            return;
        }

        const next = /** @type {StreamResponse} */ ({
            ...previous,
            title: textField(event, 'title') || previous.title,
            game_id: textField(event, 'category_id') || previous.game_id,
            game_name: textField(event, 'category_name') || previous.game_name,
            language: textField(event, 'language') || previous.language
        });
        if (sameStream(previous, next)) {
            return;
        }

        this.#live.set(login.toLowerCase(), next);
        this.#shownAt.set(login.toLowerCase(), this.#now());
        this.#emitUpdated([next]);
    }

    #startPreviewTimer() {
        this.#clearPreviewTimer();
        this.#previewTimer = setInterval(() => {
            this.#emitDuePreviews();
        }, this.#previewRefreshMs);
    }

    #clearPreviewTimer() {
        if (this.#previewTimer === null) {
            return;
        }

        clearInterval(this.#previewTimer);
        this.#previewTimer = null;
    }

    /**
     * Заменяет превью у стримов, которые давно не меняли название и игру.
     */
    #emitDuePreviews() {
        if (!this.#running || !this.#linked) {
            return;
        }

        /** @type {StreamResponse[]} */
        const due = [];
        const now = this.#now();
        for (const [key, stream] of this.#live) {
            const shownAt = this.#shownAt.get(key);
            if (shownAt !== undefined && now - shownAt < this.#previewRefreshMs) {
                continue;
            }

            this.#shownAt.set(key, now);
            due.push(stream);
        }

        this.#emitUpdated(due);
    }

    /**
     * @returns {Promise<void>}
     */
    async #prepareUsers() {
        if (this.#users.length === 0) {
            this.#users = await this.#client.getUsers(this.#logins);
            if (this.#users.length === 0) {
                throw new TwitchError('Twitch не нашёл указанные каналы');
            }
        }
        if (this.#conduitId.length === 0) {
            this.#conduitId = await this.#client.ensureConduit();
        }
    }

    /**
     * Данные не приходят: чаты молчат, следующая попытка позже предыдущей.
     * @param {string} reason
     */
    #pauseForRetry(reason) {
        if (!this.#running || this.#retryCancel) {
            return;
        }

        this.#linked = false;
        this.#clearPreviewTimer();
        this.#clearKeepalive();
        this.#dropSocket();
        this.#failures += 1;
        const delay = retryDelayMs(this.#failures);
        const minutes = retryDelayMinutes(delay);
        console.log(`Twitch: данных нет (${reason}). Уведомления приостановлены. Следующий опрос через ${minutes} мин.`);
        this.#retryCancel = this.#schedule(() => {
            void this.#retryNow();
        }, delay);
    }

    /**
     * @returns {Promise<void>}
     */
    async #retryNow() {
        this.#retryCancel = null;
        if (!this.#running) {
            return;
        }

        try {
            await this.#prepareUsers();
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (message.includes('не нашёл указанные каналы')) {
                console.log(message);
                await this.stop();
                return;
            }
            this.#pauseForRetry(message);
            return;
        }

        const ok = await this.#syncLive();
        if (!this.#running) {
            return;
        }
        if (!ok) {
            this.#pauseForRetry('опрос Helix не выполнен');
            return;
        }

        const resumed = this.#failures > 0;
        this.#failures = 0;
        this.#linked = true;
        this.#startPreviewTimer();
        if (resumed) {
            console.log('Twitch: связь восстановлена, уведомления продолжаются.');
        }

        try {
            await this.#open(this.#url, !this.#subscribed);
            if (!this.#running) {
                return;
            }
            console.log('Twitch: подключен, уведомления идут.');
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            console.log(`Twitch: сокет недоступен (${message}). Следующий опрос через 1 мин.`);
            this.#scheduleOpenRetry();
        }
    }

    /**
     * Helix уже ответил, поэтому чаты не замолкают. Сокет пробуем снова через минуту.
     */
    #scheduleOpenRetry() {
        if (!this.#running || this.#retryCancel) {
            return;
        }

        this.#retryCancel = this.#schedule(() => {
            void this.#retryNow();
        }, MINUTE_MS);
    }

    #dropSocket() {
        const socket = this.#socket;
        this.#socket = null;
        if (!socket) {
            return;
        }

        this.#dropping = true;
        socket.close();
        this.#dropping = false;
    }

    #cancelRetry() {
        if (!this.#retryCancel) {
            return;
        }

        this.#retryCancel();
        this.#retryCancel = null;
    }

    #armStatus() {
        this.#clearStatus();
        this.#statusTimer = setInterval(() => {
            this.#logStatus();
        }, STATUS_MS);
    }

    #clearStatus() {
        if (this.#statusTimer === null) {
            return;
        }

        clearInterval(this.#statusTimer);
        this.#statusTimer = null;
    }

    #logStatus() {
        if (!this.#running) {
            return;
        }

        if (this.#linked) {
            console.log('Twitch: подключен, уведомления идут.');
            return;
        }

        const minutes = retryDelayMinutes(retryDelayMs(Math.max(this.#failures, 1)));
        console.log(`Twitch: переподключение, уведомления приостановлены. Следующий опрос через ${minutes} мин.`);
    }

    /**
     * Twitch присылает session_keepalive в конце keepalive_timeout_seconds.
     * Таймер той же длины закрывает сокет раньше сообщения, и тишина без событий выглядит как обрыв.
     * @param {number} seconds
     */
    #armKeepalive(seconds) {
        this.#clearKeepalive();
        this.#keepalive = setTimeout(() => {
            this.#pauseForRetry('сокет молчит дольше окна keepalive');
        }, keepaliveWaitMs(seconds));
    }

    #clearKeepalive() {
        if (this.#keepalive === null) {
            return;
        }

        clearTimeout(this.#keepalive);
        this.#keepalive = null;
    }

    /**
     * @returns {SocketConstructor}
     */
    #socketConstructor() {
        if (this.#Socket) {
            return this.#Socket;
        }

        const candidate = /** @type {{ WebSocket?: unknown }} */ (globalThis).WebSocket;
        if (typeof candidate !== 'function') {
            throw new TwitchError('В этой версии Node.js нет WebSocket');
        }

        return /** @type {SocketConstructor} */ (candidate);
    }

    /**
     * @param {StreamResponse[]} streams
     */
    #emitStarted(streams) {
        if (!this.#running || !this.#observer || streams.length === 0) {
            return;
        }

        this.#observer.onStreamStarted(streams);
    }

    /**
     * @param {StreamResponse[]} streams
     */
    #emitUpdated(streams) {
        if (!this.#running || !this.#observer || streams.length === 0) {
            return;
        }

        this.#observer.onStreamUpdated(streams);
    }

    /**
     * @param {StreamResponse[]} streams
     */
    #emitEnded(streams) {
        if (!this.#running || !this.#observer || streams.length === 0) {
            return;
        }

        this.#observer.onStreamEnded(streams);
    }
}

/**
 * @typedef {object} EventSubMessage
 * @property {Record<string, unknown>} metadata
 * @property {Record<string, unknown>} payload
 */

/**
 * @param {unknown} data
 * @returns {Promise<EventSubMessage | null>}
 */
async function parseMessage(data) {
    const text = await readData(data);
    if (text.length === 0) {
        return null;
    }

    try {
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object') {
            return null;
        }

        const record = /** @type {Record<string, unknown>} */ (parsed);
        return {
            metadata: asRecord(record.metadata),
            payload: asRecord(record.payload)
        };
    } catch {
        return null;
    }
}

/**
 * @param {unknown} data
 * @returns {Promise<string>}
 */
async function readData(data) {
    if (typeof data === 'string') {
        return data;
    }

    if (typeof Buffer !== 'undefined' && Buffer.isBuffer(data)) {
        return data.toString('utf8');
    }

    if (data && typeof data === 'object' && 'text' in data) {
        const blob = /** @type {{ text?: unknown }} */ (data);
        if (typeof blob.text === 'function') {
            const text = await blob.text();
            return typeof text === 'string' ? text : '';
        }
    }

    return '';
}

/**
 * @param {unknown} value
 * @returns {Record<string, unknown>}
 */
function asRecord(value) {
    if (!value || typeof value !== 'object') {
        return {};
    }

    return /** @type {Record<string, unknown>} */ (value);
}

/**
 * @param {Record<string, unknown>} source
 * @param {string} key
 * @returns {string}
 */
function textField(source, key) {
    const value = source[key];
    return typeof value === 'string' ? value : '';
}

/**
 * @param {Record<string, unknown>} event
 * @returns {StreamResponse}
 */
function blankStream(event) {
    const login = textField(event, 'broadcaster_user_login');
    return /** @type {StreamResponse} */ (/** @type {unknown} */ ({
        id: textField(event, 'id'),
        user_id: textField(event, 'broadcaster_user_id'),
        user_login: login,
        user_name: textField(event, 'broadcaster_user_name') || login,
        game_id: '',
        game_name: '',
        type: textField(event, 'type') || 'live',
        title: '',
        tags: [],
        viewer_count: 0,
        started_at: textField(event, 'started_at'),
        language: '',
        thumbnail_url: '',
        tag_ids: [],
        is_mature: false
    }));
}

/**
 * @param {StreamResponse} previous
 * @param {StreamResponse} next
 * @returns {boolean}
 */
function sameStream(previous, next) {
    return previous.title === next.title
        && previous.game_name === next.game_name
        && previous.thumbnail_url === next.thumbnail_url;
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function defaultSchedule(fn, ms) {
    const handle = setTimeout(fn, ms);
    return () => {
        clearTimeout(handle);
    };
}

/**
 * Сколько ждать следующее сообщение сокета. Дольше окна Twitch, чтобы keepalive успел прийти.
 * @param {number} seconds
 * @returns {number}
 */
function keepaliveWaitMs(seconds) {
    return (seconds + KEEPALIVE_GRACE_SECONDS) * 1000;
}

module.exports = { WebSocketStrategy, keepaliveWaitMs };
