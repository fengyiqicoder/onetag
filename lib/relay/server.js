'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const { sanitizeName, isMessageId } = require('../shared/text');
const { createClaims } = require('./claims');

const BODY_MAX = 64 * 1024;
const TEXT_MAX = 20000;
const POLL_WAIT_MS = 25000;
const GROUP_LINK_SEC = 900;
const SESSIONS_PER_HOUR = 10;
const HOUR = 60 * 60 * 1000;
const LINKS_PER_MINUTE = 10;
const CLAIMS_PER_MINUTE = 10; // every attempt counts: codes are short enough to guess at
const MINUTE = 60 * 1000;
const IDLE_MAX_SEC = 30 * 24 * 60 * 60;
const TRACKED_IPS_MAX = 10000;
const KINDS = new Set(['group', 'dm']);
const PLATFORM_ORDER = ['telegram', 'discord', 'slack'];

class HttpError extends Error {
  constructor(status, error) {
    super(error);
    this.status = status;
    this.error = error;
  }
}

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest();
const isLoopback = (addr) => /^(127\.|::1$|::ffff:127\.)/.test(addr || '');
const own = (obj, key) => Object.hasOwn(obj, key);

function defaultLog(msg) {
  console.log(`${new Date().toISOString()} ${msg}`);
}

function bearer(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  return m ? m[1] : null;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    if (Number(req.headers['content-length']) > BODY_MAX) {
      reject(new HttpError(413, 'too_large'));
      return;
    }
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on('data', (c) => {
      if (failed) return;
      size += c.length;
      if (size > BODY_MAX) {
        failed = true;
        reject(new HttpError(413, 'too_large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (failed) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        const body = JSON.parse(raw);
        if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new Error('not an object');
        resolve(body);
      } catch {
        reject(new HttpError(400, 'bad_json'));
      }
    });
    req.on('error', reject);
  });
}

// The relay's HTTP API for the CLI on each owner's machine. JSON in and out.
// Message text passes through memory only and is never logged.
function createServer({
  store,
  hub,
  connectors,
  disabled = {}, // platform -> reason it is configured but not running
  adminToken,
  pollWaitMs = POLL_WAIT_MS,
  now = Date.now,
  claims = createClaims({ now }), // shared with the connectors that post codes
  discordOAuth = null, // the one-click Discord link's callback, when OAuth is configured
  log = defaultLog,
}) {
  const creations = new Map(); // ip -> timestamps of session creations in the last hour
  const linkCreations = new Map(); // `session id:platform` -> timestamps of link creations in the last minute
  const claimAttempts = new Map(); // session id -> timestamps of claim attempts in the last minute
  const adminHash = typeof adminToken === 'string' && adminToken !== '' ? sha256(adminToken) : null;

  // Behind a local proxy, the rightmost X-Forwarded-For value is the one the
  // nearest proxy appended; values to its left are client-controlled.
  function clientIp(req) {
    const peer = req.socket.remoteAddress;
    if (!isLoopback(peer)) return peer;
    const values = String(req.headers['x-forwarded-for'] || '')
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean);
    return values.length ? values[values.length - 1] : peer;
  }

  // Sliding-window counter: forgets timestamps older than `windowMs`, then
  // records one for `key` unless it already has `limit` of them.
  function allow(table, key, limit, windowMs, maxKeys = Infinity) {
    const cutoff = now() - windowMs;
    for (const [k, times] of table) {
      const recent = times.filter((t) => t > cutoff);
      if (recent.length) table.set(k, recent);
      else table.delete(k);
    }
    if (!table.has(key) && table.size >= maxKeys) return false;
    const times = table.get(key) || [];
    if (times.length >= limit) return false;
    times.push(now());
    table.set(key, times);
    return true;
  }

  const allowCreation = (ip) => allow(creations, ip, SESSIONS_PER_HOUR, HOUR, TRACKED_IPS_MAX);

  function requireSession(req, id) {
    const session = store.auth(id, bearer(req));
    if (!session) throw new HttpError(401, 'unauthorized');
    return session;
  }

  function requireAdmin(req) {
    const token = bearer(req);
    if (!adminHash || token === null || !crypto.timingSafeEqual(sha256(token), adminHash)) {
      throw new HttpError(401, 'unauthorized');
    }
  }

  // Seconds since the session's agent last waited, as the daemon reports it.
  function idleParam(raw) {
    if (typeof raw !== 'string' || !/^\d{1,12}$/.test(raw)) return 0;
    return Math.min(Number(raw), IDLE_MAX_SEC);
  }

  // Configured platforms: Telegram, Discord, Slack, then anything else.
  function platformNames() {
    const names = Object.keys(connectors);
    const rank = (n) => (PLATFORM_ORDER.includes(n) ? PLATFORM_ORDER.indexOf(n) : PLATFORM_ORDER.length);
    return names.sort((x, y) => rank(x) - rank(y));
  }

  // A connector without state() (Telegram) is ready whenever the API serves.
  const stateOf = (connector) => (typeof connector.state === 'function' ? connector.state() : 'ready');
  const botNameOf = (connector) => (typeof connector.botName === 'function' ? connector.botName() : null);

  function health() {
    const platforms = {};
    for (const name of platformNames()) platforms[name] = stateOf(connectors[name]);
    for (const [name, reason] of Object.entries(disabled)) {
      if (!own(platforms, name)) platforms[name] = `disabled: ${reason}`;
    }
    return { ok: true, platforms };
  }

  function connectorFor(platform) {
    if (typeof platform !== 'string' || !own(connectors, platform)) throw new HttpError(400, 'bad_platform');
    return connectors[platform];
  }

  // Like connectorFor, but a chat this session still has stored on a platform
  // the relay no longer runs gives null instead of 400.
  function connectorOrOrphan(platform, chatId, sessionId) {
    if (typeof platform === 'string' && own(connectors, platform)) return connectors[platform];
    const binding = typeof platform === 'string' ? store.bindingFor(platform, chatId) : null;
    if (binding && binding.sessionId === sessionId) return null;
    throw new HttpError(400, 'bad_platform');
  }

  function validChatId(chatId) {
    if ((typeof chatId !== 'string' || chatId === '') && !Number.isFinite(chatId)) {
      throw new HttpError(400, 'bad_chat');
    }
    return chatId;
  }

  // A chat may only be used by the session it is bound to.
  function requireBinding(platform, chatId, sessionId) {
    const binding = store.bindingFor(platform, chatId);
    if (!binding || binding.sessionId !== sessionId) throw new HttpError(403, 'forbidden');
  }

  async function createSession(req) {
    const body = await readBody(req);
    const given = (v) => typeof v === 'string' && v.trim() !== '';
    if (!given(body.owner) || !given(body.title)) throw new HttpError(400, 'bad_request');
    if (!allowCreation(clientIp(req))) throw new HttpError(429, 'rate_limited');
    const created = store.createSession({ owner: sanitizeName(body.owner), title: sanitizeName(body.title, 80) });
    log(`session ${created.id} created`);
    return created;
  }

  async function updateSession(req, id) {
    requireSession(req, id);
    const body = await readBody(req);
    const patch = {};
    for (const [key, max] of [['owner', 64], ['title', 80]]) {
      if (body[key] === undefined || body[key] === null) continue;
      if (typeof body[key] !== 'string') throw new HttpError(400, 'bad_request');
      patch[key] = sanitizeName(body[key], max);
    }
    store.updateSession(id, patch);
    return { ok: true };
  }

  async function createLink(req, id) {
    requireSession(req, id);
    const { platform, kind } = await readBody(req);
    const connector = connectorFor(platform);
    if (!KINDS.has(kind)) throw new HttpError(400, 'bad_kind');
    // A connector that reports its state (Discord) only hands out links once it
    // knows its bot name and while its gateway has not stopped for good.
    if (typeof connector.state === 'function') {
      const state = String(stateOf(connector));
      if (state.startsWith('stopped') || state.startsWith('failed') || botNameOf(connector) === null) {
        throw new HttpError(503, 'platform_unavailable');
      }
    }
    // Counted per platform: one `connect` asks each platform for two links, so
    // a shared budget would let a two-platform session connect half as often.
    if (!allow(linkCreations, `${id}:${platform}`, LINKS_PER_MINUTE, MINUTE)) throw new HttpError(429, 'rate_limited');
    const code = store.createLink(id, kind);
    return {
      url: connector.linkFor(code, kind),
      code,
      expiresInSec: kind === 'group' ? GROUP_LINK_SEC : null,
      say: typeof connector.sayFor === 'function' ? connector.sayFor(code, kind) : null,
      botName: botNameOf(connector),
    };
  }

  // A session claims a chat with the code the bot posted there. Neither the
  // code nor the chat title is logged.
  async function claimChat(req, id) {
    const session = requireSession(req, id);
    if (!allow(claimAttempts, id, CLAIMS_PER_MINUTE, MINUTE)) throw new HttpError(429, 'rate_limited');
    const { code } = await readBody(req);
    const normal = claims.normalize(code);
    if (!normal) throw new HttpError(400, 'bad_code');
    const taken = claims.take(normal);
    if (taken.error === 'expired') throw new HttpError(410, 'expired_code');
    if (taken.error) throw new HttpError(404, 'unknown_code');
    const { platform, chat } = taken;
    if (!own(connectors, platform)) throw new HttpError(503, 'platform_unavailable');
    const bound = store.bind(platform, chat.id, id, { kind: chat.kind, title: chat.title });
    if (bound.error) throw new HttpError(409, 'bound_elsewhere');
    connectors[platform].announce?.(chat, session);
    const view = { platform, id: String(chat.id), kind: chat.kind, title: chat.title };
    hub.publish(id, { type: 'bound', chat: view });
    return { ok: true, chat: view };
  }

  async function revokeLinks(req, id) {
    requireSession(req, id);
    const { kind } = await readBody(req);
    if (kind !== undefined && kind !== null && !KINDS.has(kind)) throw new HttpError(400, 'bad_kind');
    store.revokeLinks(id, kind ?? undefined);
    return { ok: true };
  }

  async function send(req, id) {
    requireSession(req, id);
    const { platform, chatId, replyTo, text } = await readBody(req);
    const connector = connectorOrOrphan(platform, chatId, id);
    validChatId(chatId);
    if (!connector) throw new HttpError(503, 'platform_unavailable');
    if (typeof text !== 'string' || text.trim() === '') throw new HttpError(400, 'bad_text');
    if (text.length > TEXT_MAX) throw new HttpError(413, 'text_too_long');
    if (replyTo !== undefined && replyTo !== null && !isMessageId(replyTo, platform)) throw new HttpError(400, 'bad_reply_to');
    requireBinding(platform, chatId, id);
    const result = await connector.send({ chatId, replyTo: replyTo ?? null, text });
    if (!result.ok) throw new HttpError(502, 'send_failed');
    return { ok: true, messageIds: result.messageIds, ...(result.partial ? { partial: true } : {}) };
  }

  function chats(req, id) {
    requireSession(req, id);
    return {
      chats: store.chatsOf(id).map((c) => ({ platform: c.platform, chatId: c.chatId, kind: c.kind, title: c.title })),
    };
  }

  async function unbindChat(req, id, platform, chatId) {
    requireSession(req, id);
    const connector = connectorOrOrphan(platform, chatId, id);
    requireBinding(platform, chatId, id);
    const { kind, title } = store.bindingFor(platform, chatId);
    store.unbind(platform, chatId);
    hub.drop(id, platform, chatId);
    hub.publish(id, { type: 'unbound', chat: { platform, id: String(chatId), kind, title } });
    // A platform the relay no longer runs: the stored binding is all there is.
    if (connector) await connector.send({ chatId, replyTo: null, text: 'Disconnected.' });
    return { ok: true };
  }

  async function block(req, id) {
    requireAdmin(req);
    const { blocked } = await readBody(req);
    if (typeof blocked !== 'boolean') throw new HttpError(400, 'bad_request');
    if (!store.getSession(id)) throw new HttpError(404, 'not_found');
    store.setBlocked(id, blocked);
    log(`session ${id} ${blocked ? 'blocked' : 'unblocked'}`);
    return { ok: true };
  }

  function route(req, url) {
    const { method } = req;
    const parts = url.pathname.split('/').slice(1).map(decodeURIComponent);
    const [a, b, id, sub, p1, p2] = parts;
    const n = parts.length;

    if (method === 'GET' && url.pathname === '/healthz') return health;
    if (method === 'GET' && url.pathname === '/v1/platforms') return () => ({ platforms: platformNames() });
    if (a === 'admin' && b === 'sessions' && sub === 'block' && n === 4 && method === 'POST') return () => block(req, id);
    if (a !== 'v1' || b !== 'sessions') return null;
    if (n === 2 && method === 'POST') return () => createSession(req);
    if (!id) return null;
    if (n === 3 && method === 'PATCH') return () => updateSession(req, id);
    if (n === 4 && sub === 'links' && method === 'POST') return () => createLink(req, id);
    if (n === 4 && sub === 'links' && method === 'DELETE') return () => revokeLinks(req, id);
    if (n === 4 && sub === 'claims' && method === 'POST') return () => claimChat(req, id);
    if (n === 4 && sub === 'poll' && method === 'GET') {
      return () => {
        requireSession(req, id);
        const idleSec = idleParam(url.searchParams.get('idle'));
        // A CLI from 2.3.0 on announces it takes overheard events.
        const overheard = url.searchParams.get('overheard') === '1';
        return hub.poll(id, Number(url.searchParams.get('cursor')), pollWaitMs, { idleSec, overheard });
      };
    }
    if (n === 4 && sub === 'send' && method === 'POST') return () => send(req, id);
    if (n === 4 && sub === 'chats' && method === 'GET') return () => chats(req, id);
    if (n === 6 && sub === 'chats' && method === 'DELETE' && p1 && p2) return () => unbindChat(req, id, p1, p2);
    return null;
  }

  function reply(res, status, body) {
    if (res.headersSent || res.destroyed) return;
    const payload = JSON.stringify(body);
    const headers = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) };
    if (status === 413) headers.connection = 'close';
    res.writeHead(status, headers);
    res.end(payload);
  }

  // Slack's own routes (install, OAuth callback, signed events): no session
  // auth; the connector answers them itself.
  function slackRoute(req, res) {
    let url;
    try {
      url = new URL(req.url, 'http://relay');
    } catch {
      return false;
    }
    if (!url.pathname.startsWith('/slack/')) return false;
    const slack = own(connectors, 'slack') ? connectors.slack : null;
    if (!slack || typeof slack.handleHttp !== 'function') {
      req.resume();
      reply(res, 404, { error: 'not_found' });
      return true;
    }
    Promise.resolve()
      .then(() => slack.handleHttp(req, res, url))
      .catch((err) => {
        log(`internal error on ${req.method} ${url.pathname}: ${err.message}`);
        reply(res, 500, { error: 'internal' });
      });
    return true;
  }

  function textPage(res, status, text) {
    if (res.headersSent || res.destroyed) return;
    const body = text + '\n';
    res.writeHead(status, {
      'content-type': 'text/plain; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    });
    res.end(body);
  }

  // GET /discord/oauth: where the one-click Discord link comes back. Only
  // there when OAuth is configured. Its query (Discord's code) is never logged.
  function discordRoute(req, res) {
    if (!discordOAuth || req.method !== 'GET') return false;
    let url;
    try {
      url = new URL(req.url, 'http://relay');
    } catch {
      return false;
    }
    if (url.pathname !== '/discord/oauth') return false;
    req.resume();
    Promise.resolve()
      .then(() => discordOAuth.handle(url.searchParams, { ip: clientIp(req) }))
      .then(
        ({ status, text }) => textPage(res, status, text),
        (err) => {
          log(`internal error on GET /discord/oauth: ${err.message}`);
          textPage(res, 500, 'Something went wrong. Open the link again.');
        },
      );
    return true;
  }

  async function handle(req, res) {
    if (slackRoute(req, res)) return undefined;
    if (discordRoute(req, res)) return undefined;
    let handler;
    try {
      handler = route(req, new URL(req.url, 'http://relay'));
    } catch {
      handler = null; // malformed percent-encoding
    }
    if (!handler) {
      req.resume();
      return reply(res, 404, { error: 'not_found' });
    }
    try {
      reply(res, 200, await handler());
    } catch (err) {
      if (err instanceof HttpError) {
        if (err.status === 413) req.resume();
        return reply(res, err.status, { error: err.error });
      }
      log(`internal error on ${req.method}: ${err.message}`);
      reply(res, 500, { error: 'internal' });
    }
  }

  return http.createServer((req, res) => {
    handle(req, res).catch((err) => log(`request handling failed: ${err.message}`));
  });
}

module.exports = { createServer };
