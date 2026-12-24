const posMs = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.ceil(n) : 0;
};

// Слот принадлежит сетевому запросу, включая тело ответа, но не вложенным сверкам документа.
// Дополнительно ограничиваем частоту (с 01.12.2026 токен пользователя МС: вес 4, 45 ед./3 с → 11 req/3 с)
// и ставим общую паузу очереди профиля при 429 или исчерпании x-ratelimit-remaining.
export function createMsRequestQueue(limit = 3, send = (...args) => fetch(...args), rate = {}) {
  const maxRequests = rate.maxRequests ?? 9;
  const windowMs = rate.windowMs ?? 3000;
  const minRemaining = rate.minRemaining ?? 4;
  const minCooldownMs = rate.minCooldownMs ?? 1500;
  const maxCooldownMs = rate.maxCooldownMs ?? 10_000;
  const now = rate.now ?? (() => performance.now());

  let busy = 0;
  const waiting = [];
  const sentAt = [];
  let cooldownUntil = 0;
  let streak429 = 0;
  let wakeTimer = null;

  const pruneWindow = (t) => {
    if (windowMs <= 0) { sentAt.length = 0; return; }
    while (sentAt.length && t - sentAt[0] >= windowMs) sentAt.shift();
  };

  const nextAllowedDelay = (t) => {
    const cooldownDelay = cooldownUntil > t ? cooldownUntil - t : 0;
    let windowDelay = 0;
    if (maxRequests > 0 && windowMs > 0) {
      pruneWindow(t);
      if (sentAt.length >= maxRequests) {
        windowDelay = Math.max(1, windowMs - (t - sentAt[0]) + 15);
      }
    }
    return Math.ceil(Math.max(cooldownDelay, windowDelay));
  };

  const clearWake = () => {
    if (wakeTimer) { clearTimeout(wakeTimer); wakeTimer = null; }
  };

  const scheduleWake = (delayMs) => {
    clearWake();
    // Без unref(): пока waiting не пуст, клиент ждёт Promise — процесс не должен выходить с кодом 13.
    wakeTimer = setTimeout(() => { wakeTimer = null; pump(); }, Math.max(1, delayMs));
  };

  const pump = () => {
    while (busy < limit && waiting.length > 0) {
      const t = now();
      const delay = nextAllowedDelay(t);
      if (delay > 0) {
        scheduleWake(delay);
        return;
      }
      const next = waiting.shift();
      busy += 1;
      const stamp = maxRequests > 0 && windowMs > 0 ? t : null;
      if (stamp !== null) sentAt.push(stamp);
      next.cleanup();
      next.resolve(stamp);
    }
    if (waiting.length === 0) clearWake();
  };

  const acquire = (signal) => {
    signal?.throwIfAborted();
    const t = now();
    if (waiting.length === 0 && busy < limit && nextAllowedDelay(t) === 0) {
      busy += 1;
      const stamp = maxRequests > 0 && windowMs > 0 ? t : null;
      if (stamp !== null) sentAt.push(stamp);
      return Promise.resolve(stamp);
    }
    return new Promise((resolve, reject) => {
      const entry = { resolve, cleanup: () => signal?.removeEventListener('abort', abort) };
      const abort = () => {
        const index = waiting.indexOf(entry);
        if (index < 0) return;
        waiting.splice(index, 1);
        entry.cleanup();
        if (waiting.length === 0) clearWake();
        reject(signal.reason);
      };
      waiting.push(entry);
      signal?.addEventListener('abort', abort, { once: true });
      pump();
    });
  };

  const observeResponse = (response) => {
    const h = response?.headers;
    const t = now();
    const retryAfter = posMs(h?.get?.('x-lognex-retry-after'));
    const reset = posMs(h?.get?.('x-lognex-reset'));
    const interval = posMs(h?.get?.('x-lognex-retry-timeinterval'));
    if (response.status === 429) {
      streak429 += 1;
      const expBackoff = Math.min(maxCooldownMs, minCooldownMs * (2 ** Math.min(streak429 - 1, 4)));
      const headerWait = Math.max(retryAfter, reset);
      let pauseMs;
      if (headerWait > 0) pauseMs = Math.max(headerWait + 150, streak429 > 1 ? expBackoff : 600);
      else if (interval > 0) pauseMs = Math.max(interval + 150, expBackoff);
      else pauseMs = expBackoff;
      cooldownUntil = Math.max(cooldownUntil, t + pauseMs);
      return;
    }
    if (response.status < 400) {
      streak429 = 0;
      const remRaw = h?.get?.('x-ratelimit-remaining');
      if (remRaw !== null && remRaw !== undefined && remRaw !== '') {
        const remaining = Number(remRaw);
        if (Number.isFinite(remaining) && remaining < minRemaining) {
          const waitMs = reset > 0 ? reset + 150 : (interval > 0 ? Math.min(interval, windowMs || 3000) + 150 : 1200);
          cooldownUntil = Math.max(cooldownUntil, t + waitMs);
        }
      }
    }
  };

  return {
    state: () => ({ busy, waiting: waiting.length, limit }),
    rateState: () => {
      const t = now();
      pruneWindow(t);
      return {
        inWindow: sentAt.length,
        maxRequests,
        windowMs,
        cooldownMs: cooldownUntil > t ? Math.ceil(cooldownUntil - t) : 0,
        streak429,
      };
    },
    resetRate: () => {
      sentAt.length = 0;
      cooldownUntil = 0;
      streak429 = 0;
      clearWake();
      pump();
    },
    async fetch(url, options = {}, beforeSend) {
      const stamp = await acquire(options.signal);
      let sent = false;
      try {
        options.signal?.throwIfAborted();
        await beforeSend?.();
        sent = true;
        const response = await send(url, options);
        observeResponse(response);
        const body = await response.arrayBuffer();
        return new Response([204, 205, 304].includes(response.status) ? null : body, {
          status: response.status, statusText: response.statusText, headers: response.headers,
        });
      } finally {
        if (!sent && stamp !== null) {
          const idx = sentAt.lastIndexOf(stamp);
          if (idx >= 0) sentAt.splice(idx, 1);
        }
        busy -= 1;
        pump();
      }
    },
  };
}
