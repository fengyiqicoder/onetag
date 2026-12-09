'use strict';

const childProcess = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const config = require('./config');
const { createClient } = require('./client');
const { isMessageId } = require('../shared/text');

const MAX_LINES = 50;
const BACKOFF_CAP_MS = 30000;
const LISTENING_MS = 90000;
const ONLINE_MS = 40000;
const MAX_WAIT_S = 86400;
const POLL_TIMEOUT_MS = 40000; // the relay holds a poll for 25 s
// A poll in flight that told the relay nobody had waited for this long is
// redone at once when a wait arrives, so the relay never tells guests the
// session isn't answering (it does past 600 s) while a wait is attached.
const REPOLL_IDLE_S = 60;
const REPOLL = Symbol('repoll');
const SELF = { id: 'self', name: 'OneTag (this session)' };
// Written to daemon.json. 2: messageIds may be decimal strings (Discord).
// 3: Slack chat ids (`T024BE7LD-C024BE91L`) and ts message ids.
// 4: takes overheard events from the relay and hands them to a wait that
//    asks for them (`/wait?overheard=1`).
// ensureDaemon restarts a live daemon that reports a lower protocol.
const DAEMON_PROTOCOL = 4;
const OVERHEARD_MAX = 20; // message ids in one overheard event
const OVERHEARD_MAX_AGE_MS = 10 * 60 * 1000; // older ones are never handed over
const HEARD_MAX = 500; // overheard events remembered against a relay redelivering one
const STOP_OLD_MS = 5000;

// Local daemon: one per project directory. Long-polls the relay, keeps the
// last 50 messages of each chat on disk, queues questions for `onetag wait`,
// and forwards `onetag reply` to the relay. Only /reply text leaves the machine.

function writePrivate(file, data) {
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw err;
  }
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function abortableSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
  });
}

const chatKey = (chat) => chat.platform + ':' + chat.id;

// Events from the relay end up in our own lines of `wait` output (the header
// and the "Answer with:" command), so a relay that misbehaves must not be
// able to put a newline or anything else unexpected there. Returns the
// reason an event is invalid, or null.
const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
// A decimal id (Telegram, Discord) or a Slack `<team id>-<channel id>`.
const CHAT_ID = /^(?:-?\d{1,20}|[A-Z0-9]{2,20}-[A-Z0-9]{2,20})$/;
function invalidEvent(ev) {
  if (!isObject(ev)) return 'not an object';
  const chat = ev.chat;
  if (!isObject(chat)) return 'no chat';
  if (typeof chat.platform !== 'string' || !/^[a-z]{1,20}$/.test(chat.platform)) return 'bad chat.platform';
  if ((typeof chat.id !== 'string' && typeof chat.id !== 'number') || !CHAT_ID.test(String(chat.id))) {
    return 'bad chat.id';
  }
  if (chat.kind !== 'group' && chat.kind !== 'dm') return 'bad chat.kind';
  if (ev.type === 'overheard') {
    if (chat.kind !== 'group') return 'overheard outside a group';
    const ids = ev.messageIds;
    if (!Array.isArray(ids) || !ids.length || ids.length > OVERHEARD_MAX) return 'bad messageIds';
    if (!ids.every((id) => isMessageId(id, chat.platform))) return 'bad messageIds';
    if (String(ev.messageId) !== String(ids[ids.length - 1])) return 'bad messageId';
    return null;
  }
  if (ev.type !== 'message') return null;
  if (!isMessageId(ev.messageId, chat.platform)) return 'bad messageId';
  if (typeof ev.text !== 'string') return 'bad text';
  if (!isObject(ev.from) || typeof ev.from.name !== 'string') return 'bad from.name';
  if (ev.replyTo != null) {
    if (!isObject(ev.replyTo) || !isMessageId(ev.replyTo.messageId, chat.platform) || typeof ev.replyTo.text !== 'string') {
      return 'bad replyTo';
    }
  }
  return null;
}

async function runDaemon({
  cwd,
  client,
  log = (...args) => console.error(new Date().toISOString(), ...args),
  pollWaitHint = 250,
  sleep = abortableSleep,
  pollTimeoutMs = POLL_TIMEOUT_MS,
  now = Date.now,
} = {}) {
  const dir = config.sessionDir(cwd);
  const chatsDir = path.join(dir, 'chats');
  fs.mkdirSync(chatsDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  fs.chmodSync(chatsDir, 0o700);
  const files = {
    cursor: path.join(dir, 'cursor'),
    pending: path.join(dir, 'pending.json'),
    daemon: path.join(dir, 'daemon.json'),
  };

  if (!client) {
    const identity = config.loadIdentity(cwd);
    if (!identity) throw new Error('no OneTag identity for ' + cwd + '; run onetag connect');
    client = createClient({ relay: config.relayUrl(), id: identity.id, secret: identity.secret });
  }

  let cursor = Number.parseInt(readJson(files.cursor, 0), 10) || 0;
  // Overheard items are disposable: kept in memory only, never in pending.json.
  const pending = readJson(files.pending, []).filter((p) => !(p && p.event && p.event.type === 'overheard'));
  const notices = [];
  const inFlight = new Set();
  const chats = new Map();
  for (const item of pending) chats.set(chatKey(item.event.chat), item.event.chat);
  let lastPollOk = false;
  let lastPollAt = 0;
  let polling = false;
  let lastWaitStartedAt = 0; // for status.listening
  // When a wait last arrived or ended (the daemon's start until then). Each
  // relay poll reports how long ago that was, or 0 while a wait is attached.
  let lastWaitAt = now();
  let waiter = null;
  let relayPoll = null; // { pac, idle, redo } of the relay poll in progress
  let stopped = false;
  const ac = new AbortController();

  const chatFile = (chat) =>
    path.join(chatsDir, encodeURIComponent(chat.platform) + '-' + encodeURIComponent(chat.id) + '.jsonl');
  // Identity of a message across relay restarts (seq restarts, messageId does not).
  const msgKey = (ev) => chatKey(ev.chat) + ':' + ev.messageId;

  function readContext(chat) {
    let raw = '';
    try {
      raw = fs.readFileSync(chatFile(chat), 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    const lines = [];
    for (const l of raw.split('\n')) {
      if (!l) continue;
      try {
        lines.push(JSON.parse(l));
      } catch {
        // a damaged line is dropped, not fatal
      }
    }
    return lines.slice(-MAX_LINES);
  }

  // Idempotent: a line whose messageId is already in the file is not added
  // again, so a batch retried after a failure leaves no duplicates.
  function appendContext(chat, line) {
    const lines = readContext(chat);
    if (line.messageId != null && lines.some((l) => l.messageId === line.messageId)) return;
    lines.push(line);
    const kept = lines.slice(-MAX_LINES);
    writePrivate(chatFile(chat), kept.map((l) => JSON.stringify(l)).join('\n') + '\n');
  }

  const savePending = () =>
    writePrivate(files.pending, JSON.stringify(pending.filter((p) => p.event.type !== 'overheard'), null, 2) + '\n');

  // Overheard events handled in this run, so one the relay sends again is
  // not offered twice. Bounded; oldest forgotten.
  const heard = new Set();
  function noteHeard(key) {
    heard.add(key);
    if (heard.size > HEARD_MAX) heard.delete(heard.values().next().value);
  }
  const isOverheard = (item) => item.event.type === 'overheard';
  const sameChatAs = (item, chat) => chatKey(item.event.chat) === chatKey(chat);

  // Drops overheard items of `chat` not handed to a wait yet; returns
  // whether any were dropped.
  function dropOverheard(chat, keep = () => false) {
    let dropped = false;
    for (let i = pending.length - 1; i >= 0; i--) {
      const p = pending[i];
      if (isOverheard(p) && sameChatAs(p, chat) && !inFlight.has(p) && !keep(p)) {
        pending.splice(i, 1);
        dropped = true;
      }
    }
    return dropped;
  }

  // An overheard event names messages already in the chat's context file
  // (the relay publishes each before the event). The item shows them as
  // the new messages, everything before the last of them as context. One
  // per chat waits at a time: a newer one takes over the older one's ids.
  function ingestOverheard(ev) {
    const key = msgKey(ev);
    if (heard.has(key)) return;
    noteHeard(key);
    let ids = ev.messageIds.map(String);
    for (const p of pending) {
      if (isOverheard(p) && sameChatAs(p, ev.chat) && !inFlight.has(p)) {
        ids = [...new Set([...p.event.messageIds.map(String), ...ids])].slice(-OVERHEARD_MAX);
      }
    }
    dropOverheard(ev.chat);
    const wanted = new Set(ids);
    const lines = readContext(ev.chat);
    const last = lines.findLastIndex((l) => l.messageId != null && wanted.has(String(l.messageId)));
    if (last < 0) return; // none of them is known here: nothing to show
    const before = lines.slice(0, last + 1);
    const messages = before.filter((l) => l.messageId != null && wanted.has(String(l.messageId)));
    const context = before.filter((l) => !(l.messageId != null && wanted.has(String(l.messageId))));
    const lastId = messages[messages.length - 1].messageId;
    const event = { ...ev, messageIds: messages.map((m) => m.messageId), messageId: lastId };
    pending.push({ event, context, messages, at: now() });
  }

  function ingest(ev) {
    const invalid = invalidEvent(ev);
    if (invalid) {
      log('dropped an invalid event from the relay (' + invalid + ')');
      return;
    }
    chats.set(chatKey(ev.chat), ev.chat);
    if (ev.type === 'message') {
      const lines = readContext(ev.chat);
      // A message already in the context file was handled before (queued and
      // saved first, or delivered), so a retried batch never queues it twice.
      const seen = lines.some((l) => l.messageId === ev.messageId);
      const queued = pending.some((p) => msgKey(p.event) === msgKey(ev));
      if (ev.mentioned && !ev.missed && !seen && !queued) {
        // The question has whatever was overheard in its chat as context.
        dropOverheard(ev.chat);
        pending.push({ event: ev, context: lines });
        savePending(); // before the context line, so nothing can be lost
      }
      appendContext(ev.chat, {
        ts: ev.ts,
        from: ev.from,
        text: ev.text,
        messageId: ev.messageId,
        mentioned: ev.mentioned,
        missed: ev.missed,
      });
      return;
    }
    if (ev.type === 'overheard') {
      ingestOverheard(ev);
      return;
    }
    if (ev.type === 'overheard_off') {
      dropOverheard(ev.chat); // the chat switched to "mentions only"
      return;
    }
    if (ev.type === 'unbound') {
      chats.delete(chatKey(ev.chat));
      fs.rmSync(chatFile(ev.chat), { force: true });
      for (let i = pending.length - 1; i >= 0; i--) {
        if (chatKey(pending[i].event.chat) === chatKey(ev.chat)) pending.splice(i, 1);
      }
    }
    if (ev.type === 'bound' || ev.type === 'unbound' || ev.type === 'guest_joined') notices.push(ev);
  }

  const idleSeconds = () => (waiter ? 0 : Math.max(0, Math.floor((now() - lastWaitAt) / 1000)));

  // One relay poll, cut off after pollTimeoutMs (a dead pooled connection
  // after the laptop sleeps would otherwise hang for minutes) or on stop.
  // Returns REPOLL when a wait arrived and asked for a fresh poll.
  async function pollOnce() {
    const pac = new AbortController();
    const current = { pac, idle: idleSeconds(), redo: false };
    relayPoll = current;
    const onStop = () => pac.abort(ac.signal.reason);
    ac.signal.addEventListener('abort', onStop, { once: true });
    const timer = setTimeout(
      () => pac.abort(new Error('the relay poll timed out after ' + pollTimeoutMs / 1000 + ' s')),
      pollTimeoutMs,
    );
    try {
      return await client.poll(cursor, pac.signal, { idle: current.idle, overheard: true });
    } catch (err) {
      if (current.redo && !stopped) return REPOLL;
      // Report the timeout rather than a bare "aborted".
      if (!stopped && pac.signal.aborted && pac.signal.reason instanceof Error) throw pac.signal.reason;
      throw err;
    } finally {
      clearTimeout(timer);
      ac.signal.removeEventListener('abort', onStop);
      if (relayPoll === current) relayPoll = null;
    }
  }

  async function pollLoop() {
    let failures = 0;
    while (!stopped) {
      let delay = 0;
      polling = true;
      try {
        const res = await pollOnce();
        if (res === REPOLL) continue;
        lastPollOk = true;
        lastPollAt = Date.now();
        failures = 0;
        const events = (res && res.events) || [];
        for (const ev of events) ingest(ev);
        if (events.length) savePending();
        if (res && res.cursor !== undefined && res.cursor !== cursor) {
          cursor = res.cursor;
          writePrivate(files.cursor, String(cursor) + '\n');
        }
        deliver();
        if (!events.length) delay = pollWaitHint;
      } catch (err) {
        if (stopped) break;
        lastPollOk = false;
        if (err.status === 401) {
          delay = BACKOFF_CAP_MS;
          log('relay rejected this session (401); the identity may be gone. Retrying in 30 s.');
        } else {
          delay = Math.min(BACKOFF_CAP_MS, 1000 * 2 ** failures);
          log('poll failed: ' + err.message + '; retrying in ' + delay / 1000 + ' s');
        }
        failures += 1;
      } finally {
        polling = false;
      }
      if (delay > 0 && !stopped) await sleep(delay, ac.signal);
    }
  }

  // Hands queued items and notices to the current waiter. They leave the
  // queue only once the response has been written; otherwise they stay.
  // Overheard items go only to a wait that asked for them (a CLI that knows
  // how to print them), and never once they are stale.
  function deliver() {
    if (!waiter) return;
    const t = now();
    let dropped = false;
    for (let i = pending.length - 1; i >= 0; i--) {
      const p = pending[i];
      if (isOverheard(p) && !inFlight.has(p) && !(t - p.at <= OVERHEARD_MAX_AGE_MS)) {
        pending.splice(i, 1);
        dropped = true;
      }
    }
    if (dropped) savePending();
    const items = pending.filter((p) => !inFlight.has(p) && (waiter.overheard || !isOverheard(p)));
    const ns = notices.filter((n) => !inFlight.has(n));
    if (!items.length && !ns.length) return;
    finishWaiter(items, ns);
  }

  function finishWaiter(items, ns, extra) {
    const w = waiter;
    waiter = null;
    lastWaitAt = now();
    clearTimeout(w.timer);
    if (w.res.destroyed) return;
    const handed = [...items, ...ns];
    for (const x of handed) inFlight.add(x);
    let settled = false;
    const settle = (ok) => {
      if (settled) return;
      settled = true;
      for (const x of handed) inFlight.delete(x);
      if (ok && handed.length) {
        for (const x of handed) {
          const list = x.event ? pending : notices;
          const i = list.indexOf(x);
          if (i >= 0) list.splice(i, 1);
        }
        if (items.length) savePending();
      }
      deliver();
    };
    w.res.on('finish', () => settle(true));
    w.res.on('close', () => settle(false));
    send(w.res, 200, { items, notices: ns, ...extra });
  }

  function handleWait(url, res) {
    lastWaitStartedAt = Date.now();
    lastWaitAt = now();
    if (waiter) finishWaiter([], [], { replaced: true });
    let timeout = Number(url.searchParams.get('timeout')) || 0;
    if (timeout > MAX_WAIT_S) timeout = 0; // beyond setTimeout's range: wait indefinitely
    const w = { res, timer: null, overheard: url.searchParams.get('overheard') === '1' };
    waiter = w;
    if (timeout > 0) {
      w.timer = setTimeout(() => {
        if (waiter === w) finishWaiter([], []);
      }, timeout * 1000);
    }
    res.on('close', () => {
      if (waiter === w) {
        clearTimeout(w.timer);
        waiter = null;
        lastWaitAt = now();
      }
    });
    deliver();
    if (waiter === w && relayPoll && relayPoll.idle >= REPOLL_IDLE_S) {
      relayPoll.redo = true;
      relayPoll.pac.abort();
    }
  }

  async function handleReply(body, res) {
    if (!body || typeof body.text !== 'string' || !body.text || !body.platform || body.chatId == null) {
      return send(res, 400, { error: 'platform, chatId and text are required' });
    }
    const { platform, chatId, replyTo, text } = body;
    let result;
    try {
      result = await client.send({ platform, chatId, replyTo, text });
    } catch (err) {
      return send(res, err.status || 502, { error: err.message });
    }
    const ids = (result && result.messageIds) || [];
    try {
      appendContext({ platform, id: chatId }, {
        ts: Date.now(),
        from: SELF,
        text,
        messageId: ids.length ? ids[0] : null,
        mentioned: false,
        missed: false,
      });
    } catch (err) {
      // The answer is already in the chat; failing here would make the agent send it twice.
      log('could not record the reply in the chat context: ' + err.message);
    }
    send(res, 200, result);
  }

  function status() {
    return {
      online: lastPollOk && (polling || Date.now() - lastPollAt < ONLINE_MS),
      relay: config.relayUrl(),
      chats: [...chats.values()],
      pending: pending.filter((p) => !isOverheard(p)).length,
      lastPollOk,
      listening: Boolean(waiter) || Date.now() - lastWaitStartedAt < LISTENING_MS,
    };
  }

  const token = crypto.randomBytes(32).toString('hex');
  const expected = Buffer.from('Bearer ' + token);
  const authorized = (req) => {
    const got = Buffer.from(String(req.headers.authorization || ''));
    return got.length === expected.length && crypto.timingSafeEqual(got, expected);
  };

  const server = http.createServer((req, res) => {
    if (!authorized(req)) return send(res, 401, { error: 'unauthorized' });
    const url = new URL(req.url, 'http://127.0.0.1');
    const route = req.method + ' ' + url.pathname;
    if (route === 'GET /wait') return handleWait(url, res);
    if (route === 'GET /status') return send(res, 200, status());
    if (route === 'POST /stop') {
      send(res, 200, { ok: true });
      return void stop();
    }
    if (route !== 'POST /reply') return send(res, 404, { error: 'not found' });
    readBody(req)
      .then((body) => handleReply(body, res))
      .catch((err) => send(res, err.status || 500, { error: err.message }));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  const existing = readJson(files.daemon, null);
  if (existing && existing.pid !== process.pid && pidAlive(existing.pid)) {
    server.close();
    throw new Error('another OneTag daemon (pid ' + existing.pid + ') is running for ' + cwd);
  }
  writePrivate(files.daemon, JSON.stringify({ pid: process.pid, port, token, protocol: DAEMON_PROTOCOL }) + '\n');
  log('daemon listening on 127.0.0.1:' + port);
  const loop = pollLoop();

  let stopping = null;
  function stop() {
    if (stopping) return stopping;
    stopped = true;
    ac.abort();
    const mine = readJson(files.daemon, null);
    if (mine && mine.pid === process.pid && mine.port === port) fs.rmSync(files.daemon, { force: true });
    stopping = Promise.all([
      loop,
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
    ]).then(() => log('daemon stopped'));
    return stopping;
  }

  return { port, token, stop };
}

function send(res, statusCode, body) {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(statusCode, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 1024 * 1024) {
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : null);
      } catch {
        reject(Object.assign(new Error('invalid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

// Talks to the local daemon. Uses node:http rather than fetch so a long
// `/wait` is not cut off by fetch's default header timeout.
function daemonRequest(cwd, method, urlPath, body, options) {
  const info = readJson(path.join(config.sessionDir(cwd), 'daemon.json'), null);
  if (!info) return Promise.reject(new Error('the OneTag daemon is not running'));
  return requestDaemon(info, method, urlPath, body, options);
}

// Sends one request to the daemon that `info` ({port, token}) describes.
function requestDaemon(info, method, urlPath, body, { timeoutMs = 0 } = {}) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: info.port,
        method,
        path: urlPath,
        headers: {
          authorization: 'Bearer ' + info.token,
          ...(payload === undefined
            ? {}
            : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }),
        },
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (raw += c));
        res.on('end', () => {
          let data = null;
          try {
            data = raw ? JSON.parse(raw) : null;
          } catch {
            data = null;
          }
          if (res.statusCode >= 200 && res.statusCode < 300) return resolve(data);
          const detail = data && typeof data.error === 'string' ? ': ' + data.error : '';
          const err = new Error(`daemon ${method} ${urlPath} failed with ${res.statusCode}${detail}`);
          err.status = res.statusCode;
          reject(err);
        });
        res.on('error', reject);
      },
    );
    if (timeoutMs) req.setTimeout(timeoutMs, () => req.destroy(new Error('daemon did not answer')));
    req.on('error', reject);
    req.end(payload);
  });
}

function readDaemonInfo(cwd) {
  try {
    return readJson(path.join(config.sessionDir(cwd), 'daemon.json'), null);
  } catch {
    return null; // unreadable file: treated like a missing one
  }
}

async function statusAnswers(cwd, info) {
  try {
    await daemonRequest(cwd, 'GET', '/status', undefined, { timeoutMs: 1000 });
    return { port: info.port, token: info.token };
  } catch {
    return null;
  }
}

// Polls until a daemon with a live pid answers /status, for up to 5 s.
async function awaitLive(cwd) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const info = readDaemonInfo(cwd);
    if (info && pidAlive(info.pid)) {
      const live = await statusAnswers(cwd, info);
      if (live) return live;
    }
    if (Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, 50));
  }
}

const outdated = (info) => typeof info.protocol !== 'number' || info.protocol < DAEMON_PROTOCOL;

// Asks the out-of-date daemon `info` describes to stop, and waits up to
// waitMs for its pid to die. The request goes to that daemon's own port and
// token, never to whatever daemon.json names by now. Its pending questions
// are in pending.json, so the new daemon picks them up.
async function stopOutdated(info, waitMs) {
  try {
    await requestDaemon(info, 'POST', '/stop', undefined, { timeoutMs: waitMs });
  } catch {
    // it may already be on its way out; the pid check below decides
  }
  const deadline = Date.now() + waitMs;
  while (pidAlive(info.pid)) {
    if (Date.now() >= deadline) {
      throw new Error(
        'the OneTag daemon (pid ' +
          info.pid +
          ') is out of date and did not stop; check that process ' +
          info.pid +
          ' is "onetag" before ending it',
      );
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function ensureDaemon(
  cwd,
  {
    entry = path.join(__dirname, '../../bin/onetag.js'),
    stopWaitMs = STOP_OLD_MS, // for tests
    beforeStop = async () => {}, // for tests: runs between judging a daemon out of date and stopping it
  } = {},
) {
  const dir = config.sessionDir(cwd);
  let info = readDaemonInfo(cwd);
  // A live daemon from older code is stopped and replaced. Another CLI
  // process may have replaced it meanwhile, so daemon.json is read again:
  // a current daemon named there is used, not stopped or replaced.
  while (info && pidAlive(info.pid) && outdated(info)) {
    await beforeStop(info);
    await stopOutdated(info, stopWaitMs);
    info = readDaemonInfo(cwd);
  }
  // Otherwise only a dead pid makes daemon.json stale; a live one is never replaced.
  if (info && pidAlive(info.pid)) {
    const live = await awaitLive(cwd);
    if (live) return live;
    throw new Error('the OneTag daemon (pid ' + info.pid + ') is not responding; see ' + path.join(dir, 'daemon.log'));
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.rmSync(path.join(dir, 'daemon.json'), { force: true });
  const logFd = fs.openSync(path.join(dir, 'daemon.log'), 'a', 0o600);
  try {
    const child = childProcess.spawn(process.execPath, [entry, '__daemon', cwd], {
      cwd,
      detached: true,
      stdio: ['ignore', logFd, logFd],
    });
    child.unref();
  } finally {
    fs.closeSync(logFd);
  }
  const ready = await awaitLive(cwd);
  if (ready) return ready;
  throw new Error('the OneTag daemon did not start; see ' + path.join(dir, 'daemon.log'));
}

module.exports = { runDaemon, ensureDaemon, daemonRequest, DAEMON_PROTOCOL };
