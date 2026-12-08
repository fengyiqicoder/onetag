'use strict';

const API_BASE = 'https://slack.com/api';
const CALL_TIMEOUT_MS = 15000;
const MAX_RETRIES = 3; // per call, for 429s
const SERVER_RETRY_MS = 1000; // one retry of a read after a 5xx or a network error
const MAX_WAIT_MS = 60000; // a Retry-After longer than this fails at once instead of sleeping
// Methods that only read: a lost answer is safe to ask for again. Anything
// else (chat.postMessage, reactions.add, oauth.v2.access) is never sent twice
// after a network error or a 5xx, since the first one may have gone through.
const READS = new Set(['auth.test', 'users.info', 'conversations.info', 'conversations.history']);

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class SlackError extends Error {
  constructor(message, { status = 0, code = null, retryAfter = null, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'SlackError';
    this.status = status;
    this.code = code; // Slack's `error` string, e.g. "not_in_channel"
    this.retryAfter = retryAfter;
  }
}

// Slack Web API: POST https://slack.com/api/<method>, JSON in (form for the read methods and
// oauth.v2.access), `{ ok, error }` out, HTTP 429 with Retry-After seconds.
// Tokens and secrets only ever go into the Authorization header or the form
// body, never into logs or error messages; errors carry Slack's error code.
function createSlackApi({
  apiBase = API_BASE,
  fetch = globalThis.fetch,
  sleep = realSleep,
  log = (...args) => console.error(...args),
  callTimeoutMs = CALL_TIMEOUT_MS,
  maxRetries = MAX_RETRIES,
  maxWaitMs = MAX_WAIT_MS,
} = {}) {
  async function once(method, init) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error(`slack ${method} timed out after ${callTimeoutMs} ms`)), callTimeoutMs);
    try {
      const res = await fetch(`${apiBase}/${method}`, { ...init, signal: ac.signal });
      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = null;
      }
      return { res, data };
    } finally {
      clearTimeout(timer);
    }
  }

  // `token`: the workspace's bot token (Bearer). `form`: send `body` as
  // application/x-www-form-urlencoded without a token (oauth.v2.access).
  // `retries`: how many 429s to wait out (0: fail at the first).
  async function call(method, body = {}, { token = null, form = false, retries = maxRetries } = {}) {
    const headers = {};
    let payload;
    const read = READS.has(method);
    const encode = () => new URLSearchParams(Object.entries(body).map(([k, v]) => [k, String(v)])).toString();
    if (form) {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      payload = encode();
    } else {
      if (typeof token !== 'string' || token === '') throw new SlackError(`slack ${method} needs a token`);
      headers.authorization = `Bearer ${token}`;
      if (read) {
        // Slack's read methods ignore a JSON body (users.info answers
        // user_not_found, conversations.info invalid_arguments): send a form.
        headers['content-type'] = 'application/x-www-form-urlencoded';
        payload = encode();
      } else {
        headers['content-type'] = 'application/json; charset=utf-8';
        payload = JSON.stringify(body);
      }
    }
    let rateRetries = 0;
    let retried = false;
    for (;;) {
      let res;
      let data;
      try {
        ({ res, data } = await once(method, { method: 'POST', headers, body: payload }));
      } catch (err) {
        // The message of a fetch error never holds the token (it is a header).
        const reason = String((err && err.message) || err);
        if (retried || !read) throw new SlackError(`slack ${method} failed: ${reason}`, { cause: err });
        retried = true;
        log(`slack: ${method} failed (${reason}), retrying in 1 s`);
        await sleep(SERVER_RETRY_MS);
        continue;
      }
      if (res.status === 429) {
        const h = Number(res.headers.get('retry-after'));
        const retryAfter = Number.isFinite(h) && h >= 0 ? h : 1;
        if (rateRetries >= retries || retryAfter * 1000 > maxWaitMs) {
          throw new SlackError(`slack ${method} failed: 429 rate limited for ${retryAfter} s`, {
            status: 429,
            code: 'ratelimited',
            retryAfter,
          });
        }
        rateRetries++;
        log(`slack: rate limited on ${method}, retrying in ${retryAfter} s`);
        await sleep(retryAfter * 1000);
        continue;
      }
      if (res.status >= 500) {
        if (read && !retried) {
          retried = true;
          log(`slack: ${method} failed (${res.status}), retrying in 1 s`);
          await sleep(SERVER_RETRY_MS);
          continue;
        }
        throw new SlackError(`slack ${method} failed: ${res.status}`, { status: res.status });
      }
      if (!data || typeof data !== 'object') {
        throw new SlackError(`slack ${method} failed: ${res.status} without a JSON answer`, { status: res.status });
      }
      if (data.ok !== true) {
        const code = typeof data.error === 'string' && /^[a-z0-9_.]{1,64}$/.test(data.error) ? data.error : 'unknown_error';
        throw new SlackError(`slack ${method} failed: ${code}`, { status: res.status, code });
      }
      return data;
    }
  }

  return { call };
}

module.exports = { createSlackApi, SlackError };
