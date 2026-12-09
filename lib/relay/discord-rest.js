'use strict';

const { SEND_RETRY_DELAYS_MS, neverSent, describe, pause, unrefSleep } = require('../shared/retry');

const API_BASE = 'https://discord.com/api/v10';
const USER_AGENT = 'DiscordBot (https://github.com/fengyiqicoder/onetag, 0.1)';
const CALL_TIMEOUT_MS = 15000;
const QUICK_TIMEOUT_MS = 3000; // a `quick` call: someone is waiting on a web page
const MAX_RETRIES = 3; // per request, for 429s
const SERVER_RETRY_MS = 1000; // one retry after a 5xx or a network error
const MAX_WAIT_MS = 60000; // a pause longer than this fails at once instead of sleeping
const MAX_ENTRIES = 1000; // bucket memory above this drops buckets that have reset
// A lost response to these is safe to send again; a POST could post twice.
const IDEMPOTENT = new Set(['GET', 'PUT', 'DELETE', 'HEAD', 'OPTIONS']);
const TOP_LEVEL = new Set(['channels', 'guilds', 'webhooks']);
const TOKEN_AFTER_ID = new Set(['webhooks', 'interactions']); // /webhooks/{id}/{token}

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class DiscordError extends Error {
  constructor(message, { status, code = null, retryAfter = null, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'DiscordError';
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

// The key a route's rate-limit bucket is learned under: every id segment is
// masked as ':id', except the id right after /channels/, /guilds/ or
// /webhooks/, which names the top-level resource Discord buckets by. Webhook
// tokens and reaction emoji are masked too, so a key is safe to log.
function routeKey(method, path) {
  const segs = String(path).split('?')[0].split('/');
  const out = segs.map((seg, i) => {
    if (i === 0) return seg;
    const prev = segs[i - 1];
    if (/^\d+$/.test(seg)) return TOP_LEVEL.has(prev) ? seg : ':id';
    if (prev === 'reactions') return ':id';
    if (i >= 2 && TOKEN_AFTER_ID.has(segs[i - 2]) && /^\d+$/.test(prev)) return ':id';
    return seg;
  });
  return `${method} ${out.join('/')}`;
}

// The top-level resource id kept in a route key ('' when there is none).
function majorOf(key) {
  const m = key.match(/\/(?:channels|guilds|webhooks)\/(\d+)/);
  return m ? m[1] : '';
}

// Discord REST: JSON in and out, the bot (or a bearer) token, per-bucket rate
// limits learned from X-RateLimit-* headers, and 429 retry_after handling.
// Tokens are only ever put in the Authorization header, never in logs or
// error messages.
function createDiscordRest({
  token,
  apiBase = API_BASE,
  fetch = globalThis.fetch,
  now = Date.now,
  sleep = realSleep,
  log = (...args) => console.error(...args),
  callTimeoutMs = CALL_TIMEOUT_MS,
  quickTimeoutMs = QUICK_TIMEOUT_MS,
  maxRetries = MAX_RETRIES,
  maxWaitMs = MAX_WAIT_MS,
  sendRetryDelaysMs = SEND_RETRY_DELAYS_MS,
} = {}) {
  // The pause between attempts of a send never keeps the process alive.
  const retrySleep = sleep === realSleep ? unrefSleep : sleep;
  const routeBuckets = new Map(); // route key -> bucket hash from X-RateLimit-Bucket
  const buckets = new Map(); // state key -> { remaining, limit, resetAt }
  let globalUntil = 0;

  function stateKey(key) {
    const hash = routeBuckets.get(key);
    return hash ? `${hash}|${majorOf(key)}` : `route|${key}`;
  }

  function bucketState(key, create) {
    const k = stateKey(key);
    let b = buckets.get(k);
    if (!b && create) {
      prune();
      b = { remaining: null, limit: null, resetAt: 0 };
      buckets.set(k, b);
    }
    return b;
  }

  // Wait out a global pause and an exhausted bucket. Once a wait covers a
  // pause, that pause is cleared, so a clock that does not move (tests) does
  // not loop forever; a newer pause set meanwhile still holds.
  async function waitTurn(key, maxWait = maxWaitMs) {
    for (;;) {
      const t = now();
      const b = bucketState(key, false);
      const globalWait = globalUntil > t ? globalUntil - t : 0;
      const bucketWait = b && b.remaining === 0 && b.resetAt > t ? b.resetAt - t : 0;
      const wait = Math.max(globalWait, bucketWait);
      if (wait <= 0) break;
      if (wait > maxWait) {
        throw new DiscordError(`discord ${key} failed: 429 rate limited for ${wait / 1000} s`, {
          status: 429,
          retryAfter: wait / 1000,
        });
      }
      const until = t + wait;
      const g = globalUntil;
      const r = b ? b.resetAt : 0;
      await sleep(wait);
      if (globalUntil === g && g <= until) globalUntil = 0;
      if (b && b.resetAt === r && r <= until) {
        b.remaining = b.limit;
        b.resetAt = 0;
      }
    }
    const b = bucketState(key, false);
    if (b && typeof b.remaining === 'number' && b.remaining > 0) b.remaining--; // reserve a slot
  }

  // Drop buckets whose reset has passed, and route mappings that lead nowhere,
  // once either map holds more than MAX_ENTRIES.
  function prune() {
    if (buckets.size <= MAX_ENTRIES && routeBuckets.size <= MAX_ENTRIES) return;
    const t = now();
    for (const [k, b] of buckets) if (b.resetAt <= t) buckets.delete(k);
    for (const [key] of routeBuckets) if (!buckets.has(stateKey(key))) routeBuckets.delete(key);
  }

  function learn(key, headers) {
    const hash = headers.get('x-ratelimit-bucket');
    if (!hash) return;
    prune();
    routeBuckets.set(key, hash);
    const b = bucketState(key, true);
    const remaining = headers.get('x-ratelimit-remaining');
    const limit = headers.get('x-ratelimit-limit');
    const resetAfter = headers.get('x-ratelimit-reset-after');
    const reset = headers.get('x-ratelimit-reset');
    if (remaining !== null) b.remaining = Number(remaining);
    if (limit !== null) b.limit = Number(limit);
    if (resetAfter !== null) b.resetAt = now() + Number(resetAfter) * 1000;
    else if (reset !== null) b.resetAt = now() + Math.max(0, Number(reset) * 1000 - Date.now());
  }

  function authHeader(auth) {
    if (auth === 'none') return null;
    const credential = auth && typeof auth === 'object' ? auth.bearer : token;
    if (typeof credential !== 'string' || credential === '') {
      throw new Error('discord request needs a credential: missing or empty token');
    }
    return auth && typeof auth === 'object' ? `Bearer ${credential}` : `Bot ${credential}`;
  }

  // One HTTP exchange, cut off after callTimeoutMs.
  async function once(method, url, key, headers, payload, timeoutMs) {
    const ac = new AbortController();
    const timer = setTimeout(
      () => ac.abort(new Error(`discord ${key} timed out after ${timeoutMs} ms`)),
      timeoutMs,
    );
    try {
      const res = await fetch(url, { method, headers, body: payload, signal: ac.signal });
      const text = res.status === 204 ? '' : await res.text();
      let data = null;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = null;
        }
      }
      return { res, data };
    } finally {
      clearTimeout(timer);
    }
  }

  // `quick`: for a call a person is waiting on (a web page). One attempt with
  // a short timeout; a rate limit or a 5xx fails at once instead of waiting.
  // `retrySend`: a bot message (POST /channels/:id/messages, passed by the
  // send path). It is tried again after each of sendRetryDelaysMs on a 5xx or
  // a connection that could not be made (see shared/retry), never after one
  // that broke once the request was out. `signal`: once it aborts (the relay
  // stopping), it is not tried again.
  async function request(method, path, { body, query, auth = 'bot', quick = false, retrySend = false, signal = null } = {}) {
    const timeoutMs = quick ? quickTimeoutMs : callTimeoutMs;
    const key = routeKey(method, path);
    const secrets = [token, auth && auth.bearer, path].filter((s) => typeof s === 'string' && s.length > 0);
    const redact = (s) => secrets.reduce((acc, secret) => acc.split(secret).join('[redacted]'), String(s));

    let url = apiBase + path;
    if (query) {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) qs.set(k, String(v));
      const s = qs.toString();
      if (s) url += (url.includes('?') ? '&' : '?') + s;
    }
    const headers = { 'user-agent': USER_AGENT };
    const authorization = authHeader(auth);
    if (authorization) headers.authorization = authorization;
    let payload;
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }

    let rateRetries = 0;
    let serverRetried = false;
    let sendRetries = 0;
    const canRetrySend = () =>
      retrySend && !quick && sendRetries < sendRetryDelaysMs.length && !(signal && signal.aborted);
    // False when the relay stopped meanwhile: the caller then gives up.
    let stopped = false;
    const pauseSend = async (reason) => {
      const ms = sendRetryDelaysMs[sendRetries];
      log(`discord: ${key} failed (${reason}), retrying in ${ms} ms`);
      if (await pause(retrySleep, ms, signal)) {
        sendRetries++;
        return true;
      }
      log(`discord: ${key} gave up after ${sendRetries + 1} attempts: stopping`);
      stopped = true;
      return false;
    };
    const giveUp = (err) => {
      if (sendRetries > 0 && !stopped) log(`discord: ${key} gave up after ${sendRetries + 1} attempts`);
      return err;
    };
    for (;;) {
      await waitTurn(key, quick ? 0 : maxWaitMs).catch((err) => {
        throw giveUp(err);
      });
      let res;
      let data;
      try {
        ({ res, data } = await once(method, url, key, headers, payload, timeoutMs));
      } catch (err) {
        const reason = redact(err && err.message);
        if (canRetrySend() && neverSent(err)) {
          if (await pauseSend(describe(err, reason))) continue;
          throw new DiscordError(`discord ${key} failed: ${reason}`, { status: 0, cause: err });
        }
        if (quick || serverRetried || !IDEMPOTENT.has(method)) {
          throw giveUp(new DiscordError(`discord ${key} failed: ${reason}`, { status: 0, cause: err }));
        }
        serverRetried = true;
        log(`discord: ${key} failed (${reason}), retrying in 1 s`);
        await sleep(SERVER_RETRY_MS);
        continue;
      }

      learn(key, res.headers);

      if (res.status === 429) {
        let retryAfter = data && typeof data.retry_after === 'number' ? data.retry_after : null;
        if (retryAfter === null) {
          const h = Number(res.headers.get('retry-after'));
          retryAfter = Number.isFinite(h) && h >= 0 ? h : 1;
        }
        const global = (data && data.global === true) || res.headers.get('x-ratelimit-global') === 'true';
        // Record the pause first, so later requests wait even if this one gives up.
        const until = now() + retryAfter * 1000;
        if (global) globalUntil = Math.max(globalUntil, until);
        else {
          const b = bucketState(key, true);
          b.remaining = 0;
          b.resetAt = Math.max(b.resetAt, until);
        }
        if (quick || rateRetries >= maxRetries || retryAfter * 1000 > maxWaitMs) {
          throw giveUp(
            new DiscordError(`discord ${key} failed: 429 rate limited for ${retryAfter} s`, {
              status: 429,
              code: data && data.code != null ? data.code : null,
              retryAfter,
            }),
          );
        }
        rateRetries++;
        log(`discord: rate limited on ${key}${global ? ' (global)' : ''}, retrying in ${retryAfter} s`);
        continue;
      }

      if (res.status >= 500 && canRetrySend()) {
        if (await pauseSend(res.status)) continue;
      } else if (res.status >= 500 && !retrySend && !serverRetried && !quick) {
        serverRetried = true;
        log(`discord: ${key} failed (${res.status}), retrying in 1 s`);
        await sleep(SERVER_RETRY_MS);
        continue;
      }

      if (res.status >= 200 && res.status < 300) return res.status === 204 ? null : data;

      const code = data && data.code != null ? data.code : null;
      const message = data && data.message ? redact(data.message) : res.statusText || 'error';
      throw giveUp(
        new DiscordError(`discord ${key} failed: ${res.status}${code != null ? ` (${code})` : ''} ${message}`, {
          status: res.status,
          code,
        }),
      );
    }
  }

  // Entry counts, for tests.
  const size = () => ({ routes: routeBuckets.size, buckets: buckets.size });

  return { request, size };
}

module.exports = { createDiscordRest, routeKey, DiscordError };
