const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TwitchClient, PollStrategy, WebSocketStrategy, parseTwitchObservation } = require('../twitch');
const { retryDelayMs } = require('../twitch/retryDelay');
const { keepaliveWaitMs } = require('../twitch/WebSocketStrategy');

/**
 * @param {number} status
 * @param {unknown} body
 * @returns {Response}
 */
function jsonResponse(status, body) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' }
    });
}

function tokenResponse(token) {
    return jsonResponse(200, {
        access_token: token,
        expires_in: 3600,
        token_type: 'bearer'
    });
}

function tempTokenFile() {
    return path.join(os.tmpdir(), `twitch-token-${process.pid}-${Math.random().toString(16).slice(2)}.json`);
}

/**
 * @param {string} tokenFile
 * @param {(url: string, call: { url: string, method: string, body?: string, authorization: string|null, contentType: string|null }) => Response} handler
 */
function clientWith(tokenFile, handler) {
    /** @type {{ url: string, method: string, body?: string, authorization: string|null, contentType: string|null }[]} */
    const calls = [];
    /** @type {import('../twitch/TwitchClient').FetchLike} */
    const fetchImpl = async (url, options = {}) => {
        const headers = new Headers(options.headers);
        const call = {
            url: String(url),
            method: options.method ?? 'GET',
            body: typeof options.body === 'string' ? options.body : undefined,
            authorization: headers.get('authorization'),
            contentType: headers.get('content-type')
        };
        calls.push(call);
        return handler(call.url, call);
    };

    const client = new TwitchClient({
        clientId: 'client',
        clientSecret: 'secret',
        tokenFile,
        fetch: fetchImpl
    });
    return { client, calls };
}

/**
 * @returns {Promise<void>}
 */
function settle() {
    return new Promise((resolve) => {
        setImmediate(() => {
            setImmediate(resolve);
        });
    });
}

/**
 * @param {() => boolean} ready
 * @returns {Promise<void>}
 */
async function waitFor(ready) {
    for (let attempt = 0; attempt < 20; attempt += 1) {
        if (ready()) {
            return;
        }
        await settle();
    }

    throw new Error('условие не выполнилось');
}

class FakeSocket {
    /**
     * @param {string} url
     */
    constructor(url) {
        /** @type {string} */
        this.url = url;
        /** @type {boolean} */
        this.closed = false;
        /** @type {Record<string, ((event: { data?: unknown }) => void)[]>} */
        this.listeners = {};
        FakeSocket.latest = this;
    }

    /**
     * @param {string} type
     * @param {(event: { data?: unknown }) => void} listener
     */
    addEventListener(type, listener) {
        const list = this.listeners[type] ?? [];
        list.push(listener);
        this.listeners[type] = list;
    }

    close() {
        this.closed = true;
        for (const listener of this.listeners.close ?? []) {
            listener({});
        }
    }

    /**
     * @param {unknown} message
     */
    receive(message) {
        const data = JSON.stringify(message);
        for (const listener of this.listeners.message ?? []) {
            listener({ data });
        }
    }
}

/** @type {FakeSocket | null} */
FakeSocket.latest = null;

function manualClock() {
    /** @type {(() => Promise<void>) | null} */
    let scheduled = null;
    /** @type {number[]} */
    const delays = [];
    return {
        delays,
        clock: {
            /**
             * @param {() => Promise<void>} fn
             * @param {number} [ms]
             */
            every(fn, ms) {
                delays.push(ms ?? 0);
                scheduled = fn;
            },
            stop() {
                scheduled = null;
            }
        },
        /**
         * @returns {Promise<void>}
         */
        tick() {
            if (!scheduled) {
                throw new Error('таймер не запущен');
            }
            return scheduled();
        }
    };
}

/**
 * @param {string} title
 * @param {string} [gameName]
 */
function helixStream(title, gameName = 'Chess') {
    return {
        user_login: 'bob',
        user_name: 'Bob',
        title,
        game_name: gameName,
        thumbnail_url: 'https://img/{width}x{height}.jpg'
    };
}

describe('Twitch client', function () {
    /** @type {string[]} */
    const files = [];

    afterEach(() => {
        for (const file of files.splice(0)) {
            fs.rmSync(file, { force: true });
        }
    });

    it('saves a client-credentials token and reuses it', async function () {
        const tokenFile = tempTokenFile();
        files.push(tokenFile);
        const { client, calls } = clientWith(tokenFile, () => tokenResponse('token-a'));

        assert.equal(await client.getAccessToken(), 'token-a');
        assert.equal(await client.getAccessToken(), 'token-a');
        assert.equal(calls.length, 1);

        const body = JSON.parse(calls[0].body ?? '{}');
        assert.equal(body.grant_type, 'client_credentials');
        assert.equal(body.client_id, 'client');
        assert.equal(Object.hasOwn(body, 'refresh_token'), false);

        const saved = JSON.parse(fs.readFileSync(tokenFile, 'utf8'));
        assert.equal(saved.accessToken, 'token-a');
        assert.equal(typeof saved.expiresAt, 'string');
    });

    it('requests a new token after 401 and does not refresh', async function () {
        const tokenFile = tempTokenFile();
        files.push(tokenFile);
        let tokens = 0;
        let streams = 0;
        const { client, calls } = clientWith(tokenFile, (url) => {
            if (url.includes('/oauth2/token')) {
                tokens += 1;
                return tokenResponse(`token-${tokens}`);
            }

            streams += 1;
            if (streams === 1) {
                return jsonResponse(401, { message: 'Invalid OAuth token' });
            }

            return jsonResponse(200, { data: [helixStream('Hello')] });
        });

        const statuses = await client.getStreamStatuses(['bob']);
        assert.equal(statuses[0].isLive, true);
        assert.equal(statuses[0].title, 'Hello');
        assert.equal(statuses[0].gameName, 'Chess');
        assert.equal(statuses[0].thumbnailUrl, 'https://img/{width}x{height}.jpg');
        assert.equal(tokens, 2);

        const tokenBodies = calls
            .filter(call => call.url.includes('/oauth2/token'))
            .map(call => JSON.parse(call.body ?? '{}'));
        assert.equal(tokenBodies.length, 2);
        assert.equal(tokenBodies.every(body => body.grant_type === 'client_credentials'), true);
        assert.equal(calls.some(call => (call.body ?? '').includes('refresh_token')), false);

        const streamCalls = calls.filter(call => call.url.includes('/streams'));
        assert.equal(streamCalls.at(-1)?.authorization, 'Bearer token-2');
    });

    it('returns an offline status when helix data is empty', async function () {
        const tokenFile = tempTokenFile();
        files.push(tokenFile);
        const { client } = clientWith(tokenFile, (url) => {
            if (url.includes('/oauth2/token')) {
                return tokenResponse('token-a');
            }
            return jsonResponse(200, { data: [] });
        });

        const statuses = await client.getStreamStatuses(['bob']);
        assert.equal(statuses.length, 1);
        assert.equal(statuses[0].isLive, false);
        assert.equal(statuses[0].title, '');
        assert.equal(statuses[0].stream, null);
    });

    it('rejects more than 100 logins before calling twitch', async function () {
        const tokenFile = tempTokenFile();
        files.push(tokenFile);
        const { client, calls } = clientWith(tokenFile, () => {
            throw new Error('fetch не должен вызываться');
        });
        const logins = Array.from({ length: 101 }, (_, index) => `channel${index}`);

        await assert.rejects(() => client.getStreamStatuses(logins), /100/);
        assert.equal(calls.length, 0);
    });

    it('reuses an existing conduit', async function () {
        const tokenFile = tempTokenFile();
        files.push(tokenFile);
        const { client, calls } = clientWith(tokenFile, (url, call) => {
            if (url.includes('/oauth2/token')) {
                return tokenResponse('token-a');
            }
            assert.equal(call.method, 'GET');
            return jsonResponse(200, { data: [{ id: 'existing', shard_count: 1 }] });
        });

        assert.equal(await client.ensureConduit(), 'existing');
        assert.equal(calls.some(call => call.method === 'POST' && call.url.includes('/conduits')), false);
    });
});

describe('Twitch observation', function () {
    /** @type {string[]} */
    const files = [];
    /** @type {import('../twitch').WebSocketStrategy | null} */
    let socketStrategy = null;

    afterEach(async () => {
        if (socketStrategy) {
            await socketStrategy.stop();
            socketStrategy = null;
        }
        FakeSocket.latest = null;
        for (const file of files.splice(0)) {
            fs.rmSync(file, { force: true });
        }
    });

    it('rejects an interval below one minute and unknown strategies', function () {
        assert.throws(() => parseTwitchObservation({ twitchPollIntervalMinutes: 0 }), /Интервал опроса[\s\S]*не меньше 1/);
        assert.throws(() => parseTwitchObservation({ twitchPollIntervalMinutes: '2' }), /Интервал опроса/);
        assert.throws(() => parseTwitchObservation({ twitchPreviewRefreshMinutes: 9 }), /не меньше 10/);
        assert.throws(() => parseTwitchObservation({ twitchObservation: 'webhook' }), /poll или websocket/);
        assert.deepEqual(parseTwitchObservation({}), {
            strategy: 'websocket',
            pollIntervalMinutes: 2,
            previewRefreshMinutes: 10
        });
        assert.deepEqual(parseTwitchObservation({ twitchPollIntervalMinutes: 1 }), {
            strategy: 'websocket',
            pollIntervalMinutes: 1,
            previewRefreshMinutes: 10
        });
        assert.deepEqual(parseTwitchObservation({ twitchPollIntervalMinutes: 15 }), {
            strategy: 'websocket',
            pollIntervalMinutes: 15,
            previewRefreshMinutes: 10
        });
        assert.deepEqual(parseTwitchObservation({
            twitchObservation: 'websocket',
            twitchPollIntervalMinutes: 10,
            twitchPreviewRefreshMinutes: 30
        }), {
            strategy: 'websocket',
            pollIntervalMinutes: 10,
            previewRefreshMinutes: 30
        });

        const tokenFile = tempTokenFile();
        files.push(tokenFile);
        const { client } = clientWith(tokenFile, () => tokenResponse('token-a'));
        assert.throws(() => new PollStrategy(client, 0), /не меньше 1/);
        assert.doesNotThrow(() => new PollStrategy(client, 2, { clock: { every() {}, stop() {} } }));
        assert.equal(retryDelayMs(1), 60 * 1000);
        assert.equal(retryDelayMs(2), 2 * 60 * 1000);
        assert.equal(retryDelayMs(3), 4 * 60 * 1000);
        assert.equal(retryDelayMs(4), 5 * 60 * 1000);
        assert.equal(retryDelayMs(8), 5 * 60 * 1000);
        assert.equal(keepaliveWaitMs(10), 20 * 1000);
    });

    it('reports start, update and end, and keeps the previous stream when helix fails', async function () {
        const tokenFile = tempTokenFile();
        files.push(tokenFile);
        /** @type {Record<string, unknown>[]} */
        const pages = [
            { data: [helixStream('Hello')] },
            { status: 500, message: 'unavailable' },
            { data: [helixStream('Next')] },
            { data: [] }
        ];
        const { client } = clientWith(tokenFile, (url) => {
            if (url.includes('/oauth2/token')) {
                return tokenResponse('token-a');
            }

            const page = pages.shift();
            if (page && page.status === 500) {
                return jsonResponse(500, { message: page.message });
            }
            return jsonResponse(200, page ?? { data: [] });
        });
        const clock = manualClock();
        const strategy = new PollStrategy(client, 10, { clock: clock.clock, previewRefreshMinutes: 30 });
        /** @type {string[]} */
        const events = [];
        const observer = {
            /**
             * @param {{ title?: string }[]} streams
             */
            onStreamStarted(streams) {
                events.push(`started:${streams[0].title}`);
            },
            /**
             * @param {{ title?: string }[]} streams
             */
            onStreamUpdated(streams) {
                events.push(`updated:${streams[0].title}`);
            },
            /**
             * @param {{ title?: string }[]} streams
             */
            onStreamEnded(streams) {
                events.push(`ended:${streams[0].title}`);
            }
        };

        await strategy.start(['bob'], observer);
        await clock.tick();
        await clock.tick();
        await clock.tick();
        await strategy.stop();

        assert.deepEqual(events, [
            'started:Hello',
            'updated:Next',
            'ended:Next'
        ]);
        assert.deepEqual(clock.delays, [10 * 60 * 1000, 60 * 1000, 10 * 60 * 1000]);
    });

    it('emits an update when the preview interval elapses and when the title changes', async function () {
        const tokenFile = tempTokenFile();
        files.push(tokenFile);
        /** @type {Record<string, unknown>[]} */
        const pages = [
            { data: [helixStream('Hello')] },
            { data: [helixStream('Hello')] },
            { data: [helixStream('Hello')] },
            { data: [helixStream('Next', 'Just Chatting')] },
            { data: [helixStream('Next', 'Just Chatting')] }
        ];
        const { client } = clientWith(tokenFile, (url) => {
            if (url.includes('/oauth2/token')) {
                return tokenResponse('token-a');
            }

            return jsonResponse(200, pages.shift() ?? { data: [] });
        });
        const clock = manualClock();
        let now = 0;
        const minute = 60 * 1000;
        const strategy = new PollStrategy(client, 10, {
            clock: clock.clock,
            previewRefreshMinutes: 10,
            now: () => now
        });
        /** @type {string[]} */
        const events = [];
        await strategy.start(['bob'], {
            /**
             * @param {{ title?: string }[]} streams
             */
            onStreamStarted(streams) {
                events.push(`started:${streams[0].title}`);
            },
            /**
             * @param {{ title?: string }[]} streams
             */
            onStreamUpdated(streams) {
                events.push(`updated:${streams[0].title}`);
            },
            onStreamEnded() {
            }
        });
        now = 9 * minute;
        await clock.tick();
        now = 10 * minute;
        await clock.tick();
        now = 11 * minute;
        await clock.tick();
        now = 20 * minute;
        await clock.tick();
        await strategy.stop();

        assert.deepEqual(events, [
            'started:Hello',
            'updated:Hello',
            'updated:Next'
        ]);
    });

    it('does not announce a restored live stream until it changes or ends', async function () {
        const tokenFile = tempTokenFile();
        files.push(tokenFile);
        /** @type {Record<string, unknown>[]} */
        const pages = [
            { data: [helixStream('Hello')] },
            { data: [helixStream('Next', 'Just Chatting')] },
            { data: [] }
        ];
        const { client } = clientWith(tokenFile, (url) => {
            if (url.includes('/oauth2/token')) {
                return tokenResponse('token-a');
            }

            return jsonResponse(200, pages.shift() ?? { data: [] });
        });
        const clock = manualClock();
        const strategy = new PollStrategy(client, 10, {
            clock: clock.clock,
            previewRefreshMinutes: 30,
            now: () => 0,
            restored: () => [{
                login: 'bob',
                shownAt: 0,
                stream: /** @type {import('../domain/twitch/TwitchApiModels').StreamResponse} */ ({
                    user_login: 'bob',
                    user_name: 'Bob',
                    title: 'Hello',
                    game_name: 'Chess',
                    thumbnail_url: 'https://img/{width}x{height}.jpg'
                })
            }]
        });
        /** @type {string[]} */
        const events = [];
        await strategy.start(['bob'], {
            onStreamStarted() {
                events.push('started');
            },
            /**
             * @param {{ title?: string }[]} streams
             */
            onStreamUpdated(streams) {
                events.push(`updated:${streams[0].title}`);
            },
            /**
             * @param {{ title?: string }[]} streams
             */
            onStreamEnded(streams) {
                events.push(`ended:${streams[0].title}`);
            }
        });
        await clock.tick();
        await clock.tick();
        await strategy.stop();

        assert.deepEqual(events, [
            'updated:Next',
            'ended:Next'
        ]);
    });

    it('receives stream events through a conduit websocket', async function () {
        const tokenFile = tempTokenFile();
        files.push(tokenFile);
        let streamReads = 0;
        const { client, calls } = clientWith(tokenFile, (url, call) => {
            if (url.includes('/oauth2/token')) {
                return tokenResponse('token-a');
            }
            if (url.includes('/users')) {
                return jsonResponse(200, { data: [{ id: '42', login: 'bob', display_name: 'Bob' }] });
            }
            if (url.includes('/streams')) {
                streamReads += 1;
                return jsonResponse(200, { data: [helixStream('Hello')] });
            }
            if (url.includes('/conduits/shards')) {
                return jsonResponse(200, { data: [{ id: '0', status: 'enabled' }] });
            }
            if (url.includes('/conduits') && call.method === 'GET') {
                return jsonResponse(200, { data: [] });
            }
            if (url.includes('/conduits') && call.method === 'POST') {
                return jsonResponse(200, { data: [{ id: 'conduit-1', shard_count: 1 }] });
            }
            if (url.includes('/subscriptions')) {
                const body = JSON.parse(call.body ?? '{}');
                if (body.type === 'channel.update') {
                    return jsonResponse(409, { message: 'subscription exists' });
                }
                return jsonResponse(202, { data: [{ id: 'sub' }] });
            }
            return jsonResponse(500, { message: url });
        });

        const observer = {
            /** @type {{ title: string, user_login: string }[][]} */
            started: [],
            /** @type {{ title: string }[][]} */
            updated: [],
            /** @type {{ title: string }[][]} */
            ended: [],
            /**
             * @param {{ title: string, user_login: string }[]} streams
             */
            onStreamStarted(streams) {
                this.started.push(streams);
            },
            /**
             * @param {{ title: string }[]} streams
             */
            onStreamUpdated(streams) {
                this.updated.push(streams);
            },
            /**
             * @param {{ title: string }[]} streams
             */
            onStreamEnded(streams) {
                this.ended.push(streams);
            }
        };

        const strategy = new WebSocketStrategy(client, {
            WebSocket: FakeSocket,
            url: 'wss://example/ws'
        });
        socketStrategy = strategy;
        const starting = strategy.start(['bob'], observer);
        await waitFor(() => FakeSocket.latest !== null);
        const socket = FakeSocket.latest;
        assert.ok(socket);
        socket.receive({
            metadata: { message_type: 'session_welcome' },
            payload: { session: { id: 'sess-1', keepalive_timeout_seconds: 30 } }
        });
        await starting;
        socket.receive({
            metadata: { message_type: 'session_keepalive' },
            payload: {}
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(strategy.notificationsEnabled(), true);
        assert.equal(observer.started.length, 1);
        assert.equal(observer.started[0][0].user_login, 'bob');
        assert.equal(streamReads, 1);

        const shard = calls.find(call => call.url.includes('/conduits/shards'));
        const shardBody = JSON.parse(shard?.body ?? '{}');
        assert.equal(shardBody.shards[0].transport.method, 'websocket');
        assert.equal(shardBody.shards[0].transport.session_id, 'sess-1');

        const subscriptions = calls.filter(call => call.url.includes('/subscriptions'));
        assert.equal(subscriptions.length, 3);
        assert.equal(subscriptions.every(call => call.contentType === 'application/json'), true);
        const types = subscriptions.map(call => JSON.parse(call.body ?? '{}'));
        assert.deepEqual(types.map(body => body.transport), [
            { method: 'conduit', conduit_id: 'conduit-1' },
            { method: 'conduit', conduit_id: 'conduit-1' },
            { method: 'conduit', conduit_id: 'conduit-1' }
        ]);
        assert.equal(calls.some(call => (call.body ?? '').includes('refresh_token')), false);

        socket.receive({
            metadata: { message_type: 'notification', subscription_type: 'stream.online' },
            payload: {
                event: {
                    id: '9001',
                    broadcaster_user_id: '42',
                    broadcaster_user_login: 'bob',
                    broadcaster_user_name: 'Bob',
                    type: 'live',
                    started_at: '2026-01-01T00:00:00Z'
                }
            }
        });
        await waitFor(() => streamReads === 2);
        assert.equal(observer.started.length, 1);
        assert.equal(observer.started[0][0].title, 'Hello');
        assert.equal(observer.started[0][0].user_login, 'bob');

        socket.receive({
            metadata: { message_type: 'notification', subscription_type: 'channel.update' },
            payload: {
                event: {
                    broadcaster_user_login: 'bob',
                    title: 'Next',
                    category_name: 'Just Chatting'
                }
            }
        });
        await waitFor(() => observer.updated.length === 1);
        assert.equal(observer.updated[0][0].title, 'Next');

        socket.receive({
            metadata: { message_type: 'notification', subscription_type: 'stream.offline' },
            payload: { event: { broadcaster_user_login: 'bob', broadcaster_user_name: 'Bob' } }
        });
        await waitFor(() => observer.ended.length === 1);
        assert.equal(observer.ended[0][0].title, 'Next');

        await strategy.stop();
        socketStrategy = null;
        assert.equal(socket.closed, true);
    });

    it('pauses chats and retries the poll when the socket closes', async function () {
        const tokenFile = tempTokenFile();
        files.push(tokenFile);
        /** @type {number[]} */
        const delays = [];
        /** @type {Array<() => void>} */
        const pending = [];
        const { client } = clientWith(tokenFile, (url) => {
            if (url.includes('/oauth2/token')) {
                return tokenResponse('token-a');
            }
            if (url.includes('/users')) {
                return jsonResponse(200, { data: [{ id: '42', login: 'bob', display_name: 'Bob' }] });
            }
            if (url.includes('/streams')) {
                return jsonResponse(500, { message: 'unavailable' });
            }
            if (url.includes('/conduits/shards')) {
                return jsonResponse(200, { data: [{ id: '0', status: 'enabled' }] });
            }
            if (url.includes('/conduits') && url.includes('GET') === false) {
                return jsonResponse(200, { data: [{ id: 'conduit-1', shard_count: 1 }] });
            }
            if (url.includes('/subscriptions')) {
                return jsonResponse(202, { data: [{ id: 'sub' }] });
            }
            return jsonResponse(200, { data: [] });
        });
        /** @type {string[]} */
        const events = [];
        const strategy = new WebSocketStrategy(client, {
            WebSocket: FakeSocket,
            url: 'wss://example/ws',
            /**
             * @param {() => void} fn
             * @param {number} ms
             */
            schedule(fn, ms) {
                delays.push(ms);
                pending.push(fn);
                return () => {
                    const index = pending.indexOf(fn);
                    if (index >= 0) {
                        pending.splice(index, 1);
                    }
                };
            }
        });
        socketStrategy = strategy;
        const starting = strategy.start(['bob'], {
            /**
             * @param {unknown[]} streams
             */
            onStreamUpdated(streams) {
                events.push(`updated:${streams.length}`);
            },
            onStreamStarted() {
            },
            onStreamEnded() {
            }
        });
        await waitFor(() => FakeSocket.latest !== null);
        const socket = FakeSocket.latest;
        assert.ok(socket);
        socket.receive({
            metadata: { message_type: 'session_welcome' },
            payload: { session: { id: 'sess-1', keepalive_timeout_seconds: 30 } }
        });
        await starting;
        assert.equal(strategy.notificationsEnabled(), false);
        assert.equal(delays[0], 60 * 1000);

        socket.close();
        assert.equal(delays.length, 1);
        assert.equal(events.length, 0);
    });
});
