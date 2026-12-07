const MINUTE_MS = 60 * 1000;
const MAX_RETRY_MS = 5 * MINUTE_MS;

/**
 * Пауза перед следующей попыткой. Первая — минута, дальше удваивается, потолок 5 минут.
 * Минута — нижняя граница: Helix не стоит спрашивать один и тот же запрос чаще.
 * @param {number} failureCount Сколько неудач подряд уже было, начиная с 1
 * @returns {number}
 */
function retryDelayMs(failureCount) {
    const step = Math.max(1, failureCount);
    return Math.min(MINUTE_MS * (2 ** (step - 1)), MAX_RETRY_MS);
}

/**
 * @param {number} delayMs
 * @returns {number}
 */
function retryDelayMinutes(delayMs) {
    return Math.round(delayMs / MINUTE_MS);
}

module.exports = { retryDelayMs, retryDelayMinutes, MINUTE_MS, MAX_RETRY_MS };
