'use strict';

// Retrying a bot message that failed to send. A message sent twice is worse
// than one that is lost, so a send is tried again only when the platform
// answered with a 5xx, or when the request never left this machine: the
// connection could not be made at all. A connection that broke after the
// request went out (reset, closed, timed out) may already have posted it, so
// that is not retried.

// The pauses before the second and the third attempt: 3 attempts at most,
// 1.3 s of added waiting at most.
const SEND_RETRY_DELAYS_MS = [300, 1000];

// Errors that happen before a byte of the request is sent.
const NOT_CONNECTED = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENETDOWN',
  'EHOSTDOWN',
]);
// UND_ERR_CONNECT_TIMEOUT is left out on purpose: each attempt would hold the
// chat's queue for the whole connect timeout.

// True when a thrown fetch error means the request never reached the
// platform. fetch throws TypeError('fetch failed') with the socket error as
// its `cause`; connecting to several addresses fails with an AggregateError
// whose every error must be a failed connection. Fails closed: any other
// code anywhere along the way means false.
function neverSent(err, depth = 0) {
  if (!err || typeof err !== 'object' || depth > 4) return false;
  if (typeof err.code === 'string' && !NOT_CONNECTED.has(err.code)) return false;
  if (Array.isArray(err.errors) && err.errors.length) return err.errors.every((e) => neverSent(e, depth + 1));
  if (typeof err.code === 'string') return err.cause === undefined || neverSent(err.cause, depth + 1);
  return neverSent(err.cause, depth + 1);
}

// The pause before the next attempt. Resolves early once `signal` (the relay
// stopping) aborts; true when the pause ran to its end and the send may go on.
function pause(sleep, ms, signal) {
  if (signal && signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => resolve(false);
    signal?.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(sleep(ms, signal)).then(
      () => {
        signal?.removeEventListener('abort', onAbort);
        resolve(!(signal && signal.aborted));
      },
      () => resolve(false),
    );
  });
}

// A real pause that never keeps the process alive and ends on `signal`.
function unrefSleep(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

// The system or undici error code behind a failure (ECONNRESET,
// UND_ERR_SOCKET...), from the error or its causes, or null. Only codes of
// that form: never a platform's own error string or number.
function errorCode(err, depth = 0) {
  if (!err || typeof err !== 'object' || depth > 4) return null;
  if (typeof err.code === 'string' && /^[A-Z][A-Z0-9_]{1,40}$/.test(err.code)) return err.code;
  return errorCode(err.cause, depth + 1) ?? (Array.isArray(err.errors) ? errorCode(err.errors[0], depth + 1) : null);
}

// An error's message (or `message`, e.g. one with secrets removed) for a log
// line, with its code when there is one: "fetch failed (ECONNRESET)".
function describe(err, message = String((err && err.message) || err)) {
  const code = errorCode(err);
  return code && !message.includes(code) ? `${message} (${code})` : message;
}

module.exports = { SEND_RETRY_DELAYS_MS, neverSent, errorCode, describe, pause, unrefSleep };
