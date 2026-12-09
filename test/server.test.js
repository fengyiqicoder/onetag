'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createFakeTelegram } = require('./fake-telegram');
const { createServer } = require('../lib/relay/server');
const { startRelay } = require('../lib/relay/main');
const { createStore } = require('../lib/relay/store');
const { createHub } = require('../lib/relay/hub');
const { createLimiter } = require('../lib/relay/ratelimit');
const { createTelegram } = require('../lib/relay/telegram');
const { createDiscord } = require('../lib/relay/discord');
const { createClaims } = require('../lib/relay/claims');

const BOT = 'OneTagBot';
const ADMIN = 'admin-token-123';
const GROUP = { id: -100, type: 'supergroup', title: 'Team' };
const BOB = { id: 1, is_bot: false, first_name: 'Bob', username: 'bob' };

// A relay HTTP server wired to a fake Telegram. The connector's poll loop is
// not started; tests feed updates through tg.handleUpdate.
async function setup(t, { connectors, adminToken = ADMIN, now, claims = createClaims({ now: now || Date.now }) } = {}) {
  const clock = { t: 1_000_000 };
  const fake = await createFakeTelegram({ username: BOT });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onetag-server-'));
  const storeFile = path.join(dir, 'store.json');
  const store = createStore(storeFile);
  const hub = createHub();
  const limiter = createLimiter({ now: () => clock.t, sleep: async (ms) => (clock.t += ms) });
  const tg = createTelegram({ token: 'TEST', username: BOT, apiBase: fake.url, store, hub, limiter, log: () => {}, claims });
  const logs = [];
  const server = createServer({
    store,
    hub,
    claims,
    connectors: connectors || { telegram: tg },
    adminToken,
    pollWaitMs: 50,
    log: (line) => logs.push(line),
    ...(now ? { now } : {}),
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await fake.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function req(method, url, { body, token, headers = {}, raw } = {}) {
    const h = { ...headers };
    if (token) h.authorization = 'Bearer ' + token;
    if (body !== undefined || raw !== undefined) h['content-type'] = 'application/json';
    const res = await fetch(base + url, {
      method,
      headers: h,
      body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, type: res.headers.get('content-type'), body: text ? JSON.parse(text) : null };
  }

  async function newSession(owner = 'Ann', title = 'billing bug') {
    const r = await req('POST', '/v1/sessions', { body: { owner, title } });
    assert.strictEqual(r.status, 200);
    return r.body;
  }

  let nextMessageId = 1;
  const message = (text, chat = GROUP, extra = {}) => ({
    message: { message_id: nextMessageId++, date: 1700000000, chat, from: BOB, text, ...extra },
  });
  async function bindGroup(sessionId, chat = GROUP) {
    const code = store.createLink(sessionId, 'group');
    await tg.handleUpdate(message(`/start@${BOT} ${code}`, chat));
    // The connector may send its announce text in the background.
    if (tg.idle) await tg.idle();
  }

  return { base, req, newSession, store, hub, tg, fake, storeFile, message, bindGroup, server, claims, logs };
}

test('create session then poll with its secret works', async (t) => {
  const { req, newSession } = await setup(t);
  const s = await newSession();
  assert.match(s.id, /^[0-9a-f]+$/);
  assert.strictEqual(typeof s.secret, 'string');
  const r = await req('GET', `/v1/sessions/${s.id}/poll?cursor=0`, { token: s.secret });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.type, 'application/json');
  assert.deepStrictEqual(r.body, { events: [], cursor: 0 });
});

test('session create requires owner and title and sanitizes them', async (t) => {
  const { req, store } = await setup(t);
  assert.strictEqual((await req('POST', '/v1/sessions', { body: { owner: 'Ann' } })).status, 400);
  assert.strictEqual((await req('POST', '/v1/sessions', { body: { title: 'x' } })).status, 400);
  assert.strictEqual((await req('POST', '/v1/sessions', { body: { owner: '  ', title: 'x' } })).status, 400);
  const r = await req('POST', '/v1/sessions', { body: { owner: 'A\nnn', title: 'x'.repeat(200) } });
  assert.strictEqual(r.status, 200);
  const s = store.getSession(r.body.id);
  assert.strictEqual(s.owner, 'A nn');
  assert.strictEqual(s.title.length, 80);
});

test('wrong secret gets 401', async (t) => {
  const { req, newSession } = await setup(t);
  const s = await newSession();
  for (const token of ['nope', undefined]) {
    const r = await req('GET', `/v1/sessions/${s.id}/chats`, { token });
    assert.strictEqual(r.status, 401);
    assert.deepStrictEqual(r.body, { error: 'unauthorized' });
  }
  const other = await req('GET', '/v1/sessions/ffff/chats', { token: s.secret });
  assert.strictEqual(other.status, 401);
});

test('patch session updates owner and title', async (t) => {
  const { req, newSession, store } = await setup(t);
  const s = await newSession();
  const r = await req('PATCH', `/v1/sessions/${s.id}`, { token: s.secret, body: { title: 'new title' } });
  assert.deepStrictEqual(r.body, { ok: true });
  assert.strictEqual(store.getSession(s.id).title, 'new title');
  assert.strictEqual(store.getSession(s.id).owner, 'Ann');
});

test('link endpoint returns a t.me URL with the bot username', async (t) => {
  const { req, newSession } = await setup(t);
  const s = await newSession();
  const g = await req('POST', `/v1/sessions/${s.id}/links`, { token: s.secret, body: { platform: 'telegram', kind: 'group' } });
  assert.strictEqual(g.status, 200);
  assert.strictEqual(g.body.url, `https://t.me/${BOT}?startgroup=${g.body.code}`);
  assert.strictEqual(g.body.expiresInSec, 900);
  const d = await req('POST', `/v1/sessions/${s.id}/links`, { token: s.secret, body: { platform: 'telegram', kind: 'dm' } });
  assert.strictEqual(d.body.url, `https://t.me/${BOT}?start=${d.body.code}`);
  assert.strictEqual(d.body.expiresInSec, null);
  for (const body of [{ platform: 'telegram', kind: 'channel' }, { platform: 'slack', kind: 'dm' }]) {
    assert.strictEqual((await req('POST', `/v1/sessions/${s.id}/links`, { token: s.secret, body })).status, 400);
  }
});

test('an eleventh link within a minute gets 429, per session', async (t) => {
  const clock = { t: 5_000_000 };
  const { req, newSession } = await setup(t, { now: () => clock.t });
  const a = await newSession('Ann');
  const b = await newSession('Bea');
  const link = (s, kind = 'dm') => req('POST', `/v1/sessions/${s.id}/links`, { token: s.secret, body: { platform: 'telegram', kind } });
  for (let i = 0; i < 10; i++) assert.strictEqual((await link(a, i % 2 ? 'dm' : 'group')).status, 200);
  const eleventh = await link(a);
  assert.strictEqual(eleventh.status, 429);
  assert.deepStrictEqual(eleventh.body, { error: 'rate_limited' });
  assert.strictEqual((await link(b)).status, 200);
  clock.t += 60 * 1000 + 1;
  assert.strictEqual((await link(a)).status, 200);
});

test('deleting links revokes them', async (t) => {
  const { req, newSession, store } = await setup(t);
  const s = await newSession();
  const g = await req('POST', `/v1/sessions/${s.id}/links`, { token: s.secret, body: { platform: 'telegram', kind: 'group' } });
  const d = await req('POST', `/v1/sessions/${s.id}/links`, { token: s.secret, body: { platform: 'telegram', kind: 'dm' } });
  const r = await req('DELETE', `/v1/sessions/${s.id}/links`, { token: s.secret, body: { kind: 'dm' } });
  assert.deepStrictEqual(r.body, { ok: true });
  assert.deepStrictEqual(store.useLink(d.body.code, 'dm'), { error: 'unknown' });
  assert.deepStrictEqual(store.useLink(g.body.code, 'group'), { sessionId: s.id });
});

test('send to a chat bound to another session gets 403', async (t) => {
  const { req, newSession, bindGroup, fake } = await setup(t);
  const a = await newSession('Ann');
  const b = await newSession('Bea');
  await bindGroup(a.id);
  const r = await req('POST', `/v1/sessions/${b.id}/send`, {
    token: b.secret,
    body: { platform: 'telegram', chatId: String(GROUP.id), text: 'leak' },
  });
  assert.strictEqual(r.status, 403);
  assert.ok(!fake.sent.some((b) => b.text === 'leak'));
});

test('send to an unbound chat gets 403', async (t) => {
  const { req, newSession, fake } = await setup(t);
  const s = await newSession();
  const r = await req('POST', `/v1/sessions/${s.id}/send`, {
    token: s.secret,
    body: { platform: 'telegram', chatId: '-555', text: 'hello' },
  });
  assert.strictEqual(r.status, 403);
  assert.strictEqual(fake.sent.length, 0);
});

test('send passes text and replyTo to the connector', async (t) => {
  const { req, newSession, bindGroup, fake } = await setup(t);
  const s = await newSession();
  await bindGroup(s.id);
  const r = await req('POST', `/v1/sessions/${s.id}/send`, {
    token: s.secret,
    body: { platform: 'telegram', chatId: String(GROUP.id), replyTo: 42, text: 'the answer' },
  });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.ok, true);
  assert.strictEqual(r.body.messageIds.length, 1);
  const sent = fake.sent.filter((b) => b.text === 'the answer');
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(sent[0].text, 'the answer');
  assert.strictEqual(String(sent[0].chat_id), String(GROUP.id));
  assert.strictEqual(sent[0].reply_parameters.message_id, 42);
});

test('send rejects text over 20000 chars with 413 and unknown platform with 400', async (t) => {
  const { req, newSession, bindGroup } = await setup(t);
  const s = await newSession();
  await bindGroup(s.id);
  const long = await req('POST', `/v1/sessions/${s.id}/send`, {
    token: s.secret,
    body: { platform: 'telegram', chatId: String(GROUP.id), text: 'x'.repeat(20001) },
  });
  assert.strictEqual(long.status, 413);
  const bad = await req('POST', `/v1/sessions/${s.id}/send`, {
    token: s.secret,
    body: { platform: 'slack', chatId: String(GROUP.id), text: 'x' },
  });
  assert.strictEqual(bad.status, 400);
});

test('send with empty or whitespace-only text gets 400 bad_text', async (t) => {
  const { req, newSession, bindGroup, fake } = await setup(t);
  const s = await newSession();
  await bindGroup(s.id);
  const count = fake.sent.length;
  for (const text of ['', '   \n\t']) {
    const r = await req('POST', `/v1/sessions/${s.id}/send`, {
      token: s.secret,
      body: { platform: 'telegram', chatId: String(GROUP.id), text },
    });
    assert.strictEqual(r.status, 400);
    assert.deepStrictEqual(r.body, { error: 'bad_text' });
  }
  assert.strictEqual(fake.sent.length, count);
});

test('send returns 502 when the connector reports failure', async (t) => {
  const calls = [];
  const failing = { send: async (args) => (calls.push(args), { ok: false, messageIds: [] }) };
  const { req, newSession, store } = await setup(t, { connectors: { telegram: failing } });
  const s = await newSession();
  store.bind('telegram', '-100', s.id, { kind: 'group', title: 'Team' });
  const r = await req('POST', `/v1/sessions/${s.id}/send`, {
    token: s.secret,
    body: { platform: 'telegram', chatId: '-100', text: 'hi' },
  });
  assert.strictEqual(r.status, 502);
  assert.deepStrictEqual(r.body, { error: 'send_failed' });
  assert.strictEqual(calls.length, 1);
});

async function sendWithReplyTo(t, replyTo) {
  const calls = [];
  const capture = { send: async (args) => (calls.push(args), { ok: true, messageIds: ['1300000000000000009'] }) };
  const { req, newSession, store } = await setup(t, { connectors: { telegram: capture } });
  const s = await newSession();
  store.bind('telegram', '-100', s.id, { kind: 'group', title: 'Team' });
  const r = await req('POST', `/v1/sessions/${s.id}/send`, {
    token: s.secret,
    body: { platform: 'telegram', chatId: '-100', replyTo, text: 'hi' },
  });
  return { r, calls };
}

test('send accepts a decimal-string replyTo and passes it through as a string', async (t) => {
  const { r, calls } = await sendWithReplyTo(t, '1300000000000000001');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].replyTo, '1300000000000000001');
  assert.deepStrictEqual(r.body.messageIds, ['1300000000000000009']);
});

test('send rejects replyTo "12a" with 400 bad_reply_to', async (t) => {
  const { r, calls } = await sendWithReplyTo(t, '12a');
  assert.strictEqual(r.status, 400);
  assert.deepStrictEqual(r.body, { error: 'bad_reply_to' });
  assert.strictEqual(calls.length, 0);
});

test('send still accepts an integer replyTo', async (t) => {
  const { r, calls } = await sendWithReplyTo(t, 42);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(calls[0].replyTo, 42);
});

test('send passes a partial send through', async (t) => {
  const partly = { send: async () => ({ ok: true, partial: true, messageIds: [7] }) };
  const { req, newSession, store } = await setup(t, { connectors: { telegram: partly } });
  const s = await newSession();
  store.bind('telegram', '-100', s.id, { kind: 'group', title: 'Team' });
  const r = await req('POST', `/v1/sessions/${s.id}/send`, {
    token: s.secret,
    body: { platform: 'telegram', chatId: '-100', text: 'long' },
  });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body, { ok: true, messageIds: [7], partial: true });
});

test('poll holds then returns when the hub publishes', async (t) => {
  const { req, newSession, hub } = await setup(t);
  const s = await newSession();
  const started = Date.now();
  const pending = req('GET', `/v1/sessions/${s.id}/poll?cursor=0`, { token: s.secret });
  await new Promise((r) => setTimeout(r, 15));
  hub.publish(s.id, { type: 'bound', chat: { platform: 'telegram', id: '-100' } });
  const r = await pending;
  assert.ok(Date.now() - started >= 10);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.events.length, 1);
  assert.strictEqual(r.body.events[0].type, 'bound');
  assert.strictEqual(r.body.cursor, r.body.events[0].seq);
});

test('poll passes a valid idle value to the hub and treats anything else as 0', async (t) => {
  const { req, newSession, hub } = await setup(t);
  const s = await newSession();
  const poll = (query) => req('GET', `/v1/sessions/${s.id}/poll?cursor=0${query}`, { token: s.secret });
  for (const [query, idle] of [
    ['&idle=615', 615],
    ['', 0],
    ['&idle=-5', 0],
    ['&idle=abc', 0],
    ['&idle=1.5', 0],
    ['&idle=99999999999', 30 * 24 * 60 * 60],
  ]) {
    assert.strictEqual((await poll(query)).status, 200);
    assert.strictEqual(hub.idleFor(s.id), idle, query);
  }
});

test('poll announces overheard support to the hub only with overheard=1', async (t) => {
  const { req, newSession, hub } = await setup(t);
  const s = await newSession();
  const chat = { platform: 'telegram', id: '-100', kind: 'group', title: 'Team' };
  const poll = (query) => req('GET', `/v1/sessions/${s.id}/poll?cursor=0${query}`, { token: s.secret });
  for (const [query, takes] of [
    ['&overheard=1', true],
    ['', false],
    ['&overheard=true', false],
    ['&overheard=1&idle=0', true],
  ]) {
    assert.strictEqual((await poll(query)).status, 200);
    assert.strictEqual(hub.overhear(s.id, chat, 5), takes, query);
    hub.drop(s.id, 'telegram', '-100');
  }
});

test('a client that disconnects during a held poll does not break the server', async (t) => {
  const { base, req, newSession, hub } = await setup(t);
  const s = await newSession();
  const ctrl = new AbortController();
  const aborted = fetch(`${base}/v1/sessions/${s.id}/poll?cursor=0`, {
    headers: { authorization: 'Bearer ' + s.secret },
    signal: ctrl.signal,
  }).catch((e) => e);
  await new Promise((r) => setTimeout(r, 10));
  ctrl.abort();
  await aborted;
  hub.publish(s.id, { type: 'bound', chat: { platform: 'telegram', id: '-100' } });
  await new Promise((r) => setTimeout(r, 60));
  const r = await req('GET', `/v1/sessions/${s.id}/poll?cursor=0`, { token: s.secret });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.events.length, 1);
});

test('unbinding a chat sends Disconnected and removes it from /chats', async (t) => {
  const { req, newSession, bindGroup, fake } = await setup(t);
  const s = await newSession();
  await bindGroup(s.id);
  const listed = await req('GET', `/v1/sessions/${s.id}/chats`, { token: s.secret });
  assert.deepStrictEqual(listed.body, { chats: [{ platform: 'telegram', chatId: String(GROUP.id), kind: 'group', title: 'Team' }] });

  const other = await newSession('Bea');
  const denied = await req('DELETE', `/v1/sessions/${other.id}/chats/telegram/${GROUP.id}`, { token: other.secret });
  assert.strictEqual(denied.status, 403);

  assert.strictEqual(fake.sent.filter((b) => b.text === 'Disconnected.').length, 0);
  const r = await req('DELETE', `/v1/sessions/${s.id}/chats/telegram/${encodeURIComponent(GROUP.id)}`, { token: s.secret });
  assert.deepStrictEqual(r.body, { ok: true });
  const bye = fake.sent.filter((b) => b.text === 'Disconnected.');
  assert.strictEqual(bye.length, 1);
  assert.strictEqual(String(bye[0].chat_id), String(GROUP.id));
  const after = await req('GET', `/v1/sessions/${s.id}/chats`, { token: s.secret });
  assert.deepStrictEqual(after.body, { chats: [] });
});

test('unbinding through the api publishes an unbound event', async (t) => {
  const { req, newSession, bindGroup } = await setup(t);
  const s = await newSession();
  await bindGroup(s.id);
  const first = await req('GET', `/v1/sessions/${s.id}/poll?cursor=0`, { token: s.secret });
  assert.deepStrictEqual(first.body.events.map((e) => e.type), ['bound']);
  const r = await req('DELETE', `/v1/sessions/${s.id}/chats/telegram/${GROUP.id}`, { token: s.secret });
  assert.deepStrictEqual(r.body, { ok: true });
  const next = await req('GET', `/v1/sessions/${s.id}/poll?cursor=${first.body.cursor}`, { token: s.secret });
  assert.strictEqual(next.body.events.length, 1);
  const ev = next.body.events[0];
  assert.strictEqual(ev.type, 'unbound');
  assert.deepStrictEqual(ev.chat, { platform: 'telegram', id: String(GROUP.id), kind: 'group', title: 'Team' });
});

test('admin block makes the session\'s auth fail', async (t) => {
  const { req, newSession } = await setup(t);
  const s = await newSession();
  const r = await req('POST', `/admin/sessions/${s.id}/block`, { token: ADMIN, body: { blocked: true } });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body, { ok: true });
  const denied = await req('GET', `/v1/sessions/${s.id}/chats`, { token: s.secret });
  assert.strictEqual(denied.status, 401);
  await req('POST', `/admin/sessions/${s.id}/block`, { token: ADMIN, body: { blocked: false } });
  assert.strictEqual((await req('GET', `/v1/sessions/${s.id}/chats`, { token: s.secret })).status, 200);
});

test('admin without the token gets 401', async (t) => {
  const { req, newSession, store } = await setup(t);
  const s = await newSession();
  for (const token of [undefined, 'wrong', s.secret]) {
    const r = await req('POST', `/admin/sessions/${s.id}/block`, { token, body: { blocked: true } });
    assert.strictEqual(r.status, 401);
    assert.deepStrictEqual(r.body, { error: 'unauthorized' });
  }
  assert.strictEqual(store.getSession(s.id).blocked, false);
});

test('admin routes are closed when the server has no admin token', async (t) => {
  const { req, newSession } = await setup(t, { adminToken: '' });
  const s = await newSession();
  for (const token of [undefined, '']) {
    const r = await req('POST', `/admin/sessions/${s.id}/block`, { token, body: { blocked: true } });
    assert.strictEqual(r.status, 401);
  }
});

test('healthz, unknown routes, bad json and oversized bodies', async (t) => {
  const { req } = await setup(t);
  assert.deepStrictEqual((await req('GET', '/healthz')).body, { ok: true, platforms: { telegram: 'ready' } });
  const missing = await req('GET', '/nope');
  assert.strictEqual(missing.status, 404);
  assert.strictEqual(missing.type, 'application/json');
  const bad = await req('POST', '/v1/sessions', { raw: '{nope' });
  assert.strictEqual(bad.status, 400);
  assert.deepStrictEqual(bad.body, { error: 'bad_json' });
  const big = await req('POST', '/v1/sessions', { raw: JSON.stringify({ owner: 'a', title: 'x'.repeat(70000) }) });
  assert.strictEqual(big.status, 413);
});

test('eleventh session from the same real client gets 429 even when the first forwarded value changes', async (t) => {
  const clock = { t: 5_000_000 };
  const { req } = await setup(t, { now: () => clock.t });
  const create = (xff) => req('POST', '/v1/sessions', { body: { owner: 'A', title: 't' }, headers: { 'x-forwarded-for': xff } });
  for (let i = 0; i < 10; i++) assert.strictEqual((await create(`10.9.${i}.1, 203.0.113.7`)).status, 200);
  const eleventh = await create('192.0.2.99, 203.0.113.7');
  assert.strictEqual(eleventh.status, 429);
  assert.deepStrictEqual(eleventh.body, { error: 'rate_limited' });
  clock.t += 60 * 60 * 1000 + 1;
  assert.strictEqual((await create('203.0.113.7')).status, 200);
});

test('two different last forwarded values get separate buckets', async (t) => {
  const { req } = await setup(t, { now: () => 5_000_000 });
  const create = (xff) => req('POST', '/v1/sessions', { body: { owner: 'A', title: 't' }, headers: { 'x-forwarded-for': xff } });
  for (let i = 0; i < 10; i++) assert.strictEqual((await create('1.1.1.1, 203.0.113.7')).status, 200);
  assert.strictEqual((await create('1.1.1.1, 203.0.113.7')).status, 429);
  assert.strictEqual((await create('1.1.1.1, 198.51.100.2')).status, 200);
});

test('store file contains no message text after a full message round trip', async (t) => {
  const { req, newSession, bindGroup, tg, storeFile, message } = await setup(t);
  const s = await newSession();
  await bindGroup(s.id);
  const question = 'secret question QQQ-7781';
  const answer = 'secret answer AAA-9932';
  await tg.handleUpdate(message(`@${BOT} ${question}`, GROUP, { entities: [{ type: 'mention', offset: 0, length: BOT.length + 1 }] }));
  const polled = await req('GET', `/v1/sessions/${s.id}/poll?cursor=0`, { token: s.secret });
  const msg = polled.body.events.find((e) => e.type === 'message');
  assert.strictEqual(msg.text, question);
  const sent = await req('POST', `/v1/sessions/${s.id}/send`, {
    token: s.secret,
    body: { platform: 'telegram', chatId: msg.chat.id, replyTo: msg.messageId, text: answer },
  });
  assert.strictEqual(sent.status, 200);
  const disk = fs.readFileSync(storeFile, 'utf8');
  assert.ok(!disk.includes('QQQ-7781'));
  assert.ok(!disk.includes('AAA-9932'));
  assert.ok(!disk.includes(s.secret));
});

test('startRelay with the fake telegram serves healthz and stops cleanly', async (t) => {
  const fake = await createFakeTelegram({ username: BOT });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onetag-main-'));
  t.after(async () => {
    await fake.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const relay = await startRelay({
    PORT: '0',
    DATA_DIR: path.join(dir, 'nested', 'data'),
    TELEGRAM_BOT_TOKEN: 'TEST',
    TELEGRAM_BOT_USERNAME: BOT,
    ADMIN_TOKEN: ADMIN,
    TELEGRAM_API_BASE: fake.url,
  }, { log: () => {} });
  assert.ok(relay.port > 0);
  assert.strictEqual(relay.server.keepAliveTimeout, 65000);
  assert.strictEqual(relay.server.headersTimeout, 66000);
  const r = await fetch(`http://127.0.0.1:${relay.port}/healthz`);
  assert.deepStrictEqual(await r.json(), { ok: true, platforms: { telegram: 'ready' } });
  const created = await fetch(`http://127.0.0.1:${relay.port}/v1/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ owner: 'Ann', title: 't' }),
  });
  assert.strictEqual(created.status, 200);
  assert.ok(fs.existsSync(path.join(dir, 'nested', 'data', 'store.json')));
  await relay.stop();
  assert.strictEqual(relay.server.listening, false);
});

test('startRelay stop does not wait for a held poll', async (t) => {
  const fake = await createFakeTelegram({ username: BOT });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onetag-main-'));
  t.after(async () => {
    await fake.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const relay = await startRelay(
    { PORT: '0', DATA_DIR: dir, TELEGRAM_BOT_TOKEN: 'TEST', TELEGRAM_BOT_USERNAME: BOT, ADMIN_TOKEN: ADMIN, TELEGRAM_API_BASE: fake.url },
    { log: () => {} },
  );
  const base = `http://127.0.0.1:${relay.port}`;
  const s = await (await fetch(`${base}/v1/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ owner: 'Ann', title: 't' }),
  })).json();
  const held = fetch(`${base}/v1/sessions/${s.id}/poll?cursor=0`, { headers: { authorization: 'Bearer ' + s.secret } }).catch((e) => e);
  await new Promise((r) => setTimeout(r, 30));
  const started = Date.now();
  await relay.stop();
  assert.ok(Date.now() - started < 2000, 'stop waited for the held poll');
  await held;
  assert.strictEqual(relay.server.listening, false);
});

test('startRelay rejects when a required env var is missing', async () => {
  await assert.rejects(
    startRelay({ PORT: '0', TELEGRAM_BOT_USERNAME: BOT, ADMIN_TOKEN: ADMIN }),
    /TELEGRAM_BOT_TOKEN/,
  );
});

// A Discord connector whose gateway is a stub; READY is fed by hand.
async function discordConnector({ oauth = null, ready = true, state = () => 'ready' } = {}) {
  const dc = createDiscord({
    token: 'TEST',
    applicationId: '1579778312211927062',
    store: createStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'onetag-server-dc-')), 'store.json')),
    hub: createHub(),
    limiter: createLimiter(),
    rest: { request: async () => ({}) },
    gateway: { start: async () => {}, stop: async () => {}, state },
    oauth,
    log: () => {},
  });
  if (ready) {
    await dc.handleDispatch('READY', {
      session_id: 's1',
      user: { id: '1579778312211927062', username: 'OneTagAi', bot: true },
      guilds: [],
    });
  }
  return dc;
}

test('/v1/platforms lists configured platforms', async (t) => {
  const one = await setup(t);
  assert.deepStrictEqual((await one.req('GET', '/v1/platforms')).body, { platforms: ['telegram'] });
  const dc = await discordConnector();
  const both = await setup(t, { connectors: { discord: dc, telegram: one.tg } });
  const r = await both.req('GET', '/v1/platforms');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body, { platforms: ['telegram', 'discord'] });
  const only = await setup(t, { connectors: { discord: dc } });
  assert.deepStrictEqual((await only.req('GET', '/v1/platforms')).body, { platforms: ['discord'] });
});

test('link response carries say for discord with or without oauth, and never for telegram', async (t) => {
  const base = await setup(t);
  const dc = await discordConnector();
  const dcOauth = await discordConnector({ oauth: { redirectUri: 'https://bot.example/discord/oauth' } });
  const { req, newSession } = await setup(t, { connectors: { telegram: base.tg, discord: dc, d2: dcOauth } });
  const s = await newSession();
  const link = async (platform, kind) =>
    (await req('POST', `/v1/sessions/${s.id}/links`, { token: s.secret, body: { platform, kind } })).body;

  const tg = await link('telegram', 'group');
  assert.strictEqual(tg.say, null);
  assert.strictEqual(tg.botName, BOT);
  assert.strictEqual(tg.url, `https://t.me/${BOT}?startgroup=${tg.code}`);

  const g = await link('discord', 'group');
  assert.strictEqual(g.say, `@OneTagAi connect ${g.code}`);
  assert.strictEqual(g.botName, 'OneTagAi');
  assert.strictEqual(g.expiresInSec, 900);
  assert.match(g.url, /^https:\/\/discord\.com\/oauth2\/authorize\?client_id=1579778312211927062&scope=bot&permissions=\d+$/);
  const d = await link('discord', 'dm');
  assert.strictEqual(d.say, `connect ${d.code}`);
  assert.strictEqual(d.url, 'https://discord.com/users/1579778312211927062');
  assert.strictEqual(d.expiresInSec, null);

  // With OAuth: the one-click group link plus the channel line as a fallback;
  // the direct-message way in stays the typed line.
  const o = await link('d2', 'group');
  assert.strictEqual(o.say, `@OneTagAi connect ${o.code}`);
  assert.strictEqual(o.botName, 'OneTagAi');
  assert.match(o.url, /&scope=bot\+webhook\.incoming&.*&response_type=code&.*&state=group\.[0-9a-f]{32}$/);
  const od = await link('d2', 'dm');
  assert.strictEqual(od.say, `connect ${od.code}`);
  assert.strictEqual(od.url, 'https://discord.com/users/1579778312211927062');
});

test('the link budget is per platform, so a two-platform connect gets as many tries as a telegram-only one', async (t) => {
  const clock = { t: 5_000_000 };
  const base = await setup(t);
  const dc = await discordConnector();
  const { req, newSession } = await setup(t, { connectors: { telegram: base.tg, discord: dc }, now: () => clock.t });
  const s = await newSession();
  const link = (platform, kind) => req('POST', `/v1/sessions/${s.id}/links`, { token: s.secret, body: { platform, kind } });
  // Five connects, each asking for a group and a dm link on both platforms.
  for (let i = 0; i < 5; i++) {
    for (const platform of ['telegram', 'discord']) {
      for (const kind of ['group', 'dm']) assert.strictEqual((await link(platform, kind)).status, 200, `${platform} ${kind} #${i}`);
    }
  }
  for (const platform of ['telegram', 'discord']) {
    const r = await link(platform, 'dm');
    assert.strictEqual(r.status, 429, platform);
    assert.deepStrictEqual(r.body, { error: 'rate_limited' });
  }
  clock.t += 60 * 1000 + 1;
  assert.strictEqual((await link('discord', 'dm')).status, 200);
});

test('healthz reports each platform state and stays ok', async (t) => {
  let state = 'ready';
  const base = await setup(t);
  const dc = await discordConnector({ state: () => state });
  const { req } = await setup(t, { connectors: { telegram: base.tg, discord: dc } });
  assert.deepStrictEqual((await req('GET', '/healthz')).body, { ok: true, platforms: { telegram: 'ready', discord: 'ready' } });
  state = 'stopped: 4014 Disallowed intent(s)';
  const r = await req('GET', '/healthz');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body, {
    ok: true,
    platforms: { telegram: 'ready', discord: 'stopped: 4014 Disallowed intent(s)' },
  });
});

test('discord links are refused with 503 before READY or after the gateway stopped', async (t) => {
  let state = 'connecting';
  const notReady = await discordConnector({ ready: false, state: () => state });
  const stopped = await discordConnector({ state: () => 'stopped: 4014 Disallowed intent(s)' });
  const { req, newSession } = await setup(t, { connectors: { discord: notReady, d2: stopped } });
  const s = await newSession();
  for (const platform of ['discord', 'd2']) {
    const r = await req('POST', `/v1/sessions/${s.id}/links`, { token: s.secret, body: { platform, kind: 'group' } });
    assert.strictEqual(r.status, 503);
    assert.deepStrictEqual(r.body, { error: 'platform_unavailable' });
  }
  // A gateway that is resuming after READY still hands out links.
  await notReady.handleDispatch('READY', { user: { id: '1579778312211927062', username: 'OneTagAi' }, guilds: [] });
  state = 'resuming';
  const ok = await req('POST', `/v1/sessions/${s.id}/links`, { token: s.secret, body: { platform: 'discord', kind: 'dm' } });
  assert.strictEqual(ok.status, 200);
});

test('a stored chat of a platform that is no longer configured can still be unbound, and sends to it get 503', async (t) => {
  const { req, newSession, store, fake } = await setup(t);
  const s = await newSession();
  const other = await newSession('Bea');
  const CH = '1300000000000000011';
  store.bind('discord', CH, s.id, { kind: 'group', title: 'Team #general' });
  const first = await req('GET', `/v1/sessions/${s.id}/poll?cursor=0`, { token: s.secret });

  const sent = await req('POST', `/v1/sessions/${s.id}/send`, {
    token: s.secret,
    body: { platform: 'discord', chatId: CH, text: 'hi' },
  });
  assert.strictEqual(sent.status, 503);
  assert.deepStrictEqual(sent.body, { error: 'platform_unavailable' });
  // Not bound to this session: still a plain bad_platform / forbidden.
  const foreign = await req('POST', `/v1/sessions/${other.id}/send`, {
    token: other.secret,
    body: { platform: 'discord', chatId: CH, text: 'hi' },
  });
  assert.strictEqual(foreign.status, 400);
  assert.deepStrictEqual(foreign.body, { error: 'bad_platform' });
  const denied = await req('DELETE', `/v1/sessions/${other.id}/chats/discord/${CH}`, { token: other.secret });
  assert.strictEqual(denied.status, 400);
  assert.strictEqual(store.bindingFor('discord', CH).sessionId, s.id);
  const slack = await req('DELETE', `/v1/sessions/${s.id}/chats/slack/1`, { token: s.secret });
  assert.strictEqual(slack.status, 400);

  const r = await req('DELETE', `/v1/sessions/${s.id}/chats/discord/${CH}`, { token: s.secret });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body, { ok: true });
  assert.strictEqual(store.bindingFor('discord', CH), null);
  assert.deepStrictEqual((await req('GET', `/v1/sessions/${s.id}/chats`, { token: s.secret })).body, { chats: [] });
  assert.strictEqual(fake.sent.length, 0); // no connector was called
  const next = await req('GET', `/v1/sessions/${s.id}/poll?cursor=${first.body.cursor}`, { token: s.secret });
  assert.deepStrictEqual(next.body.events.map((e) => [e.type, e.chat.platform, e.chat.id]), [['unbound', 'discord', CH]]);
});

test('healthz lists a disabled platform with its reason, and /v1/platforms leaves it out', async (t) => {
  const base = await setup(t);
  const store = createStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'onetag-server-dis-')), 'store.json'));
  const server = createServer({
    store,
    hub: createHub(),
    connectors: { telegram: base.tg },
    disabled: { discord: 'missing required environment variable(s): DISCORD_APPLICATION_ID' },
    adminToken: ADMIN,
    log: () => {},
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const url = `http://127.0.0.1:${server.address().port}`;
  assert.deepStrictEqual(await (await fetch(`${url}/healthz`)).json(), {
    ok: true,
    platforms: {
      telegram: 'ready',
      discord: 'disabled: missing required environment variable(s): DISCORD_APPLICATION_ID',
    },
  });
  assert.deepStrictEqual(await (await fetch(`${url}/v1/platforms`)).json(), { platforms: ['telegram'] });
});

// A code the bot would post in GROUP, as the raw 8 characters.
const issueCode = (claims, chat = { id: '-100', kind: 'group', title: 'Team' }) => claims.issue('telegram', chat);
const claim = (req, s, code) => req('POST', `/v1/sessions/${s.id}/claims`, { token: s.secret, body: { code } });

test('claiming a code binds the chat, announces it and publishes bound', async (t) => {
  const { req, newSession, store, hub, tg, fake, claims, logs } = await setup(t);
  const s = await newSession();
  const code = issueCode(claims);
  const r = await claim(req, s, code.toLowerCase().slice(0, 4) + '-' + code.toLowerCase().slice(4));
  assert.strictEqual(r.status, 200);
  const chat = { platform: 'telegram', id: '-100', kind: 'group', title: 'Team' };
  assert.deepStrictEqual(r.body, { ok: true, chat });
  assert.strictEqual(store.bindingFor('telegram', '-100').sessionId, s.id);
  await tg.idle();
  assert.deepStrictEqual(fake.sent.map((b) => [b.chat_id, b.text, b.reply_parameters]), [
    ['-100', `Connected to Ann's session "billing bug". Just ask here: the session answers when a message is meant for it, and mentioning @${BOT} always works. I read messages in this chat for context. For mentions only, send /mentions@${BOT}.`, undefined],
  ]);
  const events = (await hub.poll(s.id, 0, 0)).events;
  assert.strictEqual(events.length, 1);
  assert.strictEqual(events[0].type, 'bound');
  assert.deepStrictEqual(events[0].chat, chat);
  // One use only.
  assert.deepStrictEqual((await claim(req, s, code)).body, { error: 'unknown_code' });
  assert.ok(!logs.join('\n').includes('Team') && !logs.join('\n').includes(code), logs.join('\n'));
});

test('claim accepts lowercase, dashed and spaced codes', async (t) => {
  const { req, newSession, claims } = await setup(t);
  const s = await newSession();
  for (const shape of [(c) => c.toLowerCase(), (c) => c.slice(0, 4).toLowerCase() + '-' + c.slice(4).toLowerCase(), (c) => c.slice(0, 4) + ' ' + c.slice(4)]) {
    const code = issueCode(claims, { id: String(-Math.floor(Math.random() * 1e9) - 1), kind: 'group', title: 'T' });
    const r = await claim(req, s, shape(code));
    assert.strictEqual(r.status, 200, shape(code));
  }
});

test('claim errors: bad, unknown, expired, bound elsewhere, unauthorized', async (t) => {
  const clock = { t: 5_000_000 };
  const { req, newSession, claims, store } = await setup(t, { now: () => clock.t });
  const s = await newSession();
  for (const code of ['', 'ABC', 'ABCDEFGI', 42, null]) {
    const r = await claim(req, s, code);
    assert.deepStrictEqual([r.status, r.body], [400, { error: 'bad_code' }], String(code));
  }
  assert.deepStrictEqual((await claim(req, s, 'ABCDEFGH')).body, { error: 'unknown_code' });
  assert.strictEqual((await claim(req, s, 'ABCDEFGH')).status, 404);
  const old = issueCode(claims);
  clock.t += 15 * 60 * 1000;
  const expired = await claim(req, s, old);
  assert.deepStrictEqual([expired.status, expired.body], [410, { error: 'expired_code' }]);
  const other = await newSession('Eve', 'x');
  store.bind('telegram', '-100', other.id, { kind: 'group', title: 'Team' });
  const taken = await claim(req, s, issueCode(claims));
  assert.deepStrictEqual([taken.status, taken.body], [409, { error: 'bound_elsewhere' }]);
  assert.strictEqual(store.bindingFor('telegram', '-100').sessionId, other.id);
  const wrong = await req('POST', `/v1/sessions/${s.id}/claims`, { token: 'nope', body: { code: issueCode(claims) } });
  assert.strictEqual(wrong.status, 401);
});

test('a code for a platform the relay does not run gets 503', async (t) => {
  const { req, newSession, claims } = await setup(t);
  const s = await newSession();
  const code = claims.issue('slack', { id: '5', kind: 'group', title: 'x' });
  const r = await claim(req, s, code);
  assert.deepStrictEqual([r.status, r.body], [503, { error: 'platform_unavailable' }]);
});

test('the 11th claim attempt in a minute is 429 even with a valid code, which stays usable', async (t) => {
  const clock = { t: 5_000_000 };
  const { req, newSession, claims } = await setup(t, { now: () => clock.t });
  const s = await newSession();
  for (let i = 0; i < 10; i++) assert.notStrictEqual((await claim(req, s, 'ZZZZZZZZ')).status, 429);
  const code = issueCode(claims);
  const limited = await claim(req, s, code);
  assert.deepStrictEqual([limited.status, limited.body], [429, { error: 'rate_limited' }]);
  // Another session has its own budget.
  const other = await newSession('Eve', 'x');
  assert.strictEqual((await claim(req, other, 'ZZZZZZZZ')).status, 404);
  clock.t += 60 * 1000 + 1;
  assert.strictEqual((await claim(req, s, code)).status, 200);
});

test('a code is unknown after the bot was removed from the group', async (t) => {
  const { req, newSession, claims, tg } = await setup(t);
  const s = await newSession();
  const code = issueCode(claims);
  await tg.handleUpdate({
    my_chat_member: {
      chat: GROUP,
      from: BOB,
      date: 1700000000,
      old_chat_member: { user: { id: 999, is_bot: true }, status: 'member' },
      new_chat_member: { user: { id: 999, is_bot: true }, status: 'left' },
    },
  });
  assert.deepStrictEqual((await claim(req, s, code)).body, { error: 'unknown_code' });
});

test('a code is unknown after the group was bound by link in the meantime', async (t) => {
  const { req, newSession, claims, bindGroup } = await setup(t);
  const s = await newSession();
  const other = await newSession('Eve', 'x');
  const code = issueCode(claims);
  await bindGroup(other.id);
  assert.deepStrictEqual((await claim(req, s, code)).body, { error: 'unknown_code' });
});

test('a dotted ts replyTo is accepted only for slack; slack refuses anything else', async (t) => {
  const calls = [];
  const capture = { send: async (args) => (calls.push(args), { ok: true, messageIds: ['1'] }) };
  const { req, newSession, store } = await setup(t, { connectors: { telegram: capture, discord: capture, slack: capture } });
  const s = await newSession();
  const chats = { telegram: '-100', discord: '1300000000000000000', slack: 'T1ACME-C0GENERAL' };
  for (const [platform, chatId] of Object.entries(chats)) store.bind(platform, chatId, s.id, { kind: 'group', title: 'x' });
  const send = (platform, replyTo) =>
    req('POST', `/v1/sessions/${s.id}/send`, { token: s.secret, body: { platform, chatId: chats[platform], replyTo, text: 'hi' } });
  for (const platform of ['telegram', 'discord']) {
    const r = await send(platform, '1.5');
    assert.deepStrictEqual([r.status, r.body], [400, { error: 'bad_reply_to' }], platform);
  }
  assert.strictEqual((await send('slack', '1765000000.000100')).status, 200);
  for (const bad of ['1765000000', 42, 'abc']) {
    const r = await send('slack', bad);
    assert.deepStrictEqual([r.status, r.body], [400, { error: 'bad_reply_to' }], String(bad));
  }
  assert.deepStrictEqual(calls.map((c) => c.replyTo), ['1765000000.000100']);
});
