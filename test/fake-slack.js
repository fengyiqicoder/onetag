'use strict';

const crypto = require('node:crypto');
const http = require('node:http');

// An in-process stand-in for the Slack Web API (POST /api/<method>), plus
// helpers that sign Events API requests the way Slack does.
//
// State the test fills in:
//   tokens    bot token -> { teamId, botUserId }; any other token gets invalid_auth
//   users     `${teamId}:${userId}` -> user object for users.info
//   channels  `${teamId}:${channelId}` -> channel object for conversations.info
//   history   `${teamId}:${channelId}` -> messages, newest first, for conversations.history
//   oauth     code -> oauth.v2.access answer
// Recorded: calls ({ method, headers, body, teamId }), posted (chat.postMessage
// bodies with teamId and ts), reactions (reactions.add bodies with teamId).
// Hooks: respond(method, fn) where fn(call) returns { status, headers, body };
// rateLimitOnce(method, retryAfter); fail(method, error) answers { ok: false, error } once.
function createFakeSlack() {
  const fake = {
    url: null, // apiBase for the client is url + '/api'
    tokens: {},
    users: {},
    channels: {},
    history: {},
    oauth: {},
    calls: [],
    posted: [],
    reactions: [],
  };
  let nextTs = 1765000000000100n; // microseconds
  const ts = () => {
    const v = String(nextTs++);
    return `${v.slice(0, 10)}.${v.slice(10)}`;
  };
  const hooks = new Map();
  const limits = [];
  const failures = [];

  const ok = (body) => ({ status: 200, body: { ok: true, ...body } });
  const no = (error) => ({ status: 200, body: { ok: false, error } });

  const builtins = {
    'oauth.v2.access': (c) => (Object.hasOwn(fake.oauth, c.body.code) ? { status: 200, body: fake.oauth[c.body.code] } : no('invalid_code')),
    'auth.revoke': () => ok({ revoked: true }),
    'auth.test': (c) => ok({ team_id: c.teamId, user_id: fake.tokens[c.token].botUserId }),
    'chat.postMessage': (c) => {
      const t = ts();
      fake.posted.push({ teamId: c.teamId, ts: t, ...c.body });
      return ok({ channel: c.body.channel, ts: t, message: { ts: t } });
    },
    'reactions.add': (c) => {
      fake.reactions.push({ teamId: c.teamId, ...c.body });
      return ok({});
    },
    'users.info': (c) => {
      const u = fake.users[`${c.teamId}:${c.body.user}`];
      return u ? ok({ user: u }) : no('user_not_found');
    },
    'conversations.info': (c) => {
      const ch = fake.channels[`${c.teamId}:${c.body.channel}`];
      return ch ? ok({ channel: ch }) : no('channel_not_found');
    },
    'conversations.history': (c) => {
      let list = fake.history[`${c.teamId}:${c.body.channel}`] || [];
      if (c.body.latest) {
        const cut = Number(c.body.latest);
        list = list.filter((m) => (c.body.inclusive ? Number(m.ts) <= cut : Number(m.ts) < cut));
      }
      return ok({ messages: list.slice(0, Math.min(Number(c.body.limit) || 15, 15)), has_more: false });
    },
  };

  function send(res, { status = 200, headers = {}, body }) {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(body === undefined ? '' : JSON.stringify(body));
  }

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const method = new URL(req.url, 'http://fake').pathname.replace(/^\/api\//, '');
      let body = {};
      if (String(req.headers['content-type']).startsWith('application/x-www-form-urlencoded')) {
        body = Object.fromEntries(new URLSearchParams(raw));
      } else if (raw) {
        try {
          body = JSON.parse(raw);
        } catch {
          body = { raw };
        }
      }
      const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
      const token = m ? m[1] : null;
      const known = token !== null && Object.hasOwn(fake.tokens, token);
      const call = { method, headers: req.headers, body, token, teamId: known ? fake.tokens[token].teamId : null };
      fake.calls.push(call);
      const limit = limits.findIndex((l) => l.method === method);
      if (limit !== -1) {
        const [l] = limits.splice(limit, 1);
        send(res, { status: 429, headers: { 'retry-after': String(l.retryAfter) }, body: { ok: false, error: 'ratelimited' } });
        return;
      }
      if (method !== 'oauth.v2.access' && !known) {
        send(res, no('invalid_auth'));
        return;
      }
      const failure = failures.findIndex((f) => f.method === method);
      if (failure !== -1) {
        const [f] = failures.splice(failure, 1);
        send(res, no(f.error));
        return;
      }
      const handler = hooks.get(method) || builtins[method];
      if (!handler) {
        send(res, no('unknown_method'));
        return;
      }
      send(res, handler(call));
    });
  });

  fake.respond = (method, fn) => {
    if (fn) hooks.set(method, fn);
    else hooks.delete(method);
  };
  fake.rateLimitOnce = (method, retryAfter = 1) => limits.push({ method, retryAfter });
  fake.fail = (method, error) => failures.push({ method, error });
  fake.callsTo = (method) => fake.calls.filter((c) => c.method === method);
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

// The v0 signature Slack puts in X-Slack-Signature.
function sign(secret, timestamp, raw) {
  return 'v0=' + crypto.createHmac('sha256', secret).update(`v0:${timestamp}:${raw}`).digest('hex');
}

// POSTs an Events API payload to `${baseUrl}/slack/events`, signed with
// `secret` at `timestamp` (seconds; defaults to now). `signature` overrides
// the computed one; `headers` adds more (e.g. x-slack-retry-num).
async function postEvent(baseUrl, payload, { secret, timestamp = Math.floor(Date.now() / 1000), signature, headers = {} } = {}) {
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const res = await fetch(`${baseUrl}/slack/events`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-slack-request-timestamp': String(timestamp),
      'x-slack-signature': signature || sign(secret, timestamp, raw),
      ...headers,
    },
    body: raw,
  });
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body, text };
}

module.exports = { createFakeSlack, sign, postEvent };
