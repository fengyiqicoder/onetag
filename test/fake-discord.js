'use strict';

const http = require('node:http');

// ---------------------------------------------------------------------------
// REST half: an in-process stand-in for the Discord HTTP API.
// ---------------------------------------------------------------------------

// Does a concrete `method path` match a pattern such as
// `PUT /channels/:id/messages/:id/reactions/:id/@me`? Segments starting with
// ':' match any one segment.
function matches(pattern, method, path) {
  const [pMethod, pPath] = pattern.split(' ');
  if (pMethod !== method) return false;
  const want = pPath.split('/');
  const got = path.split('/');
  return want.length === got.length && want.every((w, i) => w.startsWith(':') || w === got[i]);
}

// Records every call as {method, path, query, headers, body} in `calls`.
// Hooks:
//   respond(routeKey, fn)  fn(call) returns {status = 200, headers, body}, or a promise of it;
//                          a body of undefined with status 204 sends nothing.
//                          Pass fn = null to remove the hook.
//   rateLimitOnce(routeKey, {retryAfter, global, bucket})  the next matching
//                          call gets a 429 with that retry_after.
// Resolves once listening, so `url` is ready to pass as the client's apiBase.
function createFakeDiscordRest() {
  const fake = {
    calls: [],
    url: null,
    // GET /gateway/bot
    gatewayBot: {
      url: 'wss://gateway.discord.gg',
      shards: 1,
      session_start_limit: { total: 1000, remaining: 1000, reset_after: 0, max_concurrency: 1 },
    },
    me: { id: '1200000000000000001', username: 'OneTagAi', bot: true }, // GET /users/@me with a bot token
    oauthUser: { id: '1200000000000000002', username: 'ann' }, // GET /users/@me with a bearer token
    tokenResponse: { access_token: 'fake-access-token', token_type: 'Bearer', expires_in: 604800, scope: 'bot' },
    channels: {}, // id -> channel object for GET /channels/:id
    history: {}, // channel id -> messages, newest first, for GET /channels/:id/messages
    sent: [], // {channelId, body} of every POST /channels/:id/messages
    reactions: [], // {channelId, messageId, emoji} of every reaction PUT
    dms: {}, // recipient id -> DM channel
  };
  let nextSnowflake = 1300000000000000100n;
  const snowflake = () => String(nextSnowflake++);
  const hooks = []; // {pattern, fn}
  const limits = []; // {pattern, retryAfter, global, bucket}

  const ok = (body) => ({ status: 200, body });
  const builtins = [
    ['GET /gateway/bot', () => ok(fake.gatewayBot)],
    [
      'POST /channels/:id/messages',
      (c) => {
        const channelId = c.path.split('/')[2];
        fake.sent.push({ channelId, body: c.body });
        return ok({ id: snowflake(), channel_id: channelId, content: c.body && c.body.content });
      },
    ],
    [
      'PUT /channels/:id/messages/:id/reactions/:id/@me',
      (c) => {
        const [, , channelId, , messageId, , emoji] = c.path.split('/');
        fake.reactions.push({ channelId, messageId, emoji: decodeURIComponent(emoji) });
        return { status: 204 };
      },
    ],
    [
      'GET /channels/:id/messages',
      (c) => {
        const list = fake.history[c.path.split('/')[2]] || [];
        const limit = Number(c.query.limit) || 50;
        return ok(list.slice(0, limit));
      },
    ],
    [
      'GET /channels/:id',
      (c) => {
        const id = c.path.split('/')[2];
        return ok(fake.channels[id] || { id, type: 0 });
      },
    ],
    [
      'POST /users/@me/channels',
      (c) => {
        const recipient = String(c.body && c.body.recipient_id);
        if (!fake.dms[recipient]) fake.dms[recipient] = { id: snowflake(), type: 1, recipients: [{ id: recipient }] };
        return ok(fake.dms[recipient]);
      },
    ],
    [
      'GET /users/@me',
      (c) => ok(String(c.headers.authorization || '').startsWith('Bearer ') ? fake.oauthUser : fake.me),
    ],
    ['POST /oauth2/token', () => ok(fake.tokenResponse)],
    ['DELETE /webhooks/:id/:token', () => ({ status: 204 })],
  ];

  function send(res, { status = 200, headers = {}, body } = {}) {
    if (status === 204 || body === undefined) {
      res.writeHead(status, headers);
      res.end();
      return;
    }
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  }

  function parseBody(raw, type) {
    if (!raw) return undefined;
    if (String(type).startsWith('application/x-www-form-urlencoded')) {
      return Object.fromEntries(new URLSearchParams(raw));
    }
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const u = new URL(req.url, 'http://fake');
      const path = u.pathname.replace(/^\/api(\/v\d+)?(?=\/)/, '');
      const call = {
        method: req.method,
        path,
        query: Object.fromEntries(u.searchParams),
        headers: req.headers,
        body: parseBody(raw, req.headers['content-type']),
      };
      fake.calls.push(call);

      const limitAt = limits.findIndex((l) => matches(l.pattern, req.method, path));
      if (limitAt !== -1) {
        const [l] = limits.splice(limitAt, 1);
        const headers = { 'retry-after': String(Math.ceil(l.retryAfter)) };
        if (l.global) headers['x-ratelimit-global'] = 'true';
        else {
          headers['x-ratelimit-scope'] = 'user';
          if (l.bucket) headers['x-ratelimit-bucket'] = l.bucket;
        }
        send(res, {
          status: 429,
          headers,
          body: { message: 'You are being rate limited.', retry_after: l.retryAfter, global: !!l.global },
        });
        return;
      }
      const hook = [...hooks].reverse().find((h) => matches(h.pattern, req.method, path));
      const handler = hook ? hook.fn : builtins.find(([p]) => matches(p, req.method, path))?.[1];
      if (!handler) {
        send(res, { status: 404, body: { message: '404: Not Found', code: 0 } });
        return;
      }
      // A hook may answer with a promise (one that never settles hangs the call).
      Promise.resolve(handler(call)).then((r) => send(res, r));
    });
  });

  fake.respond = (pattern, fn) => {
    for (let i = hooks.length - 1; i >= 0; i--) if (hooks[i].pattern === pattern) hooks.splice(i, 1);
    if (fn) hooks.push({ pattern, fn });
  };

  fake.rateLimitOnce = (pattern, { retryAfter = 1, global = false, bucket } = {}) => {
    limits.push({ pattern, retryAfter, global, bucket });
  };

  fake.callsTo = (pattern) => fake.calls.filter((c) => matches(pattern, c.method, c.path));

  fake.close = () =>
    new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      fake.url = `http://127.0.0.1:${server.address().port}`;
      resolve(fake);
    });
  });
}

// ---------------------------------------------------------------------------
// Gateway half: a stand-in for the WHATWG WebSocket class. Nothing touches the
// network; the test plays the server with the helpers below.
// ---------------------------------------------------------------------------

// Every instance is kept in FakeWebSocket.instances (reset it per test).
// Test helpers:
//   sent              parsed frames the client sent, in order
//   raw               the same frames as sent strings
//   url               the url the client opened
//   closedWith        the code the client passed to close(), or null
//   serverOpen()      fire 'open'
//   serverSend(p)     fire 'message'; an object is JSON-encoded, a string is sent as is
//   serverClose(code, reason)  fire 'close' as if the server closed
//   serverError()     fire 'error'
class FakeWebSocket {
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    this.raw = [];
    this.closedWith = null;
    this.listeners = {};
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type, fn) {
    (this.listeners[type] = this.listeners[type] || []).push(fn);
  }

  removeEventListener(type, fn) {
    this.listeners[type] = (this.listeners[type] || []).filter((f) => f !== fn);
  }

  emit(type, event) {
    const prop = this[`on${type}`];
    if (typeof prop === 'function') prop.call(this, event);
    for (const fn of [...(this.listeners[type] || [])]) fn.call(this, event);
  }

  send(str) {
    if (this.readyState > 1) throw new Error('FakeWebSocket: send after close');
    if (typeof str !== 'string') throw new Error('FakeWebSocket: only text frames');
    this.raw.push(str);
    this.sent.push(JSON.parse(str));
  }

  // A client close: record the code and fire 'close' like a finished handshake.
  close(code) {
    if (this.closedWith !== null || this.readyState === 3) return;
    this.closedWith = code === undefined ? 1005 : code;
    this.readyState = 3;
    this.emit('close', { type: 'close', code: this.closedWith, reason: '', wasClean: true });
  }

  serverOpen() {
    this.readyState = 1;
    this.emit('open', { type: 'open' });
  }

  serverSend(payload) {
    if (this.readyState === 0) this.readyState = 1;
    const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
    this.emit('message', { type: 'message', data });
  }

  serverClose(code, reason = '') {
    this.readyState = 3;
    this.emit('close', { type: 'close', code, reason, wasClean: true });
  }

  serverError() {
    this.emit('error', { type: 'error' });
  }
}
FakeWebSocket.instances = [];
FakeWebSocket.CONNECTING = 0;
FakeWebSocket.OPEN = 1;
FakeWebSocket.CLOSING = 2;
FakeWebSocket.CLOSED = 3;

module.exports = { createFakeDiscordRest, FakeWebSocket };
