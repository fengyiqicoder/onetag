'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createFakeTelegram } = require('./fake-telegram');
const { createFakeDiscordRest, FakeWebSocket } = require('./fake-discord');
const { startRelay } = require('../lib/relay/main');

const ADMIN = 'admin-token-123';
const TG_BOT = 'OneTagBot';
const APP_ID = '1579778312211927062';
const BOT_USER = { id: APP_ID, username: 'OneTagAi', bot: true };
const NO_PLATFORM =
  'no chat platform configured: set TELEGRAM_BOT_TOKEN and TELEGRAM_BOT_USERNAME, or DISCORD_BOT_TOKEN and DISCORD_APPLICATION_ID';
const NO_WEBSOCKET =
  'Discord needs a WebSocket: start node with --experimental-websocket (Node 20) or use Node 22 or later';

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

async function fakes(t) {
  FakeWebSocket.instances = [];
  const telegram = await createFakeTelegram({ username: TG_BOT });
  const discord = await createFakeDiscordRest();
  discord.me = BOT_USER;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onetag-main-'));
  t.after(async () => {
    await telegram.close();
    await discord.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const telegramEnv = { TELEGRAM_BOT_TOKEN: 'TEST', TELEGRAM_BOT_USERNAME: TG_BOT, TELEGRAM_API_BASE: telegram.url };
  const discordEnv = { DISCORD_BOT_TOKEN: 'TEST', DISCORD_APPLICATION_ID: APP_ID, DISCORD_API_BASE: discord.url };
  const base = { PORT: '0', DATA_DIR: dir, ADMIN_TOKEN: ADMIN };
  return { telegram, discord, dir, telegramEnv, discordEnv, base };
}

// Answers the relay's gateway connection with HELLO and READY.
async function connectGateway() {
  for (let i = 0; i < 100 && !FakeWebSocket.instances.length; i++) await flush();
  const ws = FakeWebSocket.instances[0];
  assert.ok(ws, 'the relay opened no gateway connection');
  ws.serverOpen();
  ws.serverSend({ op: 10, d: { heartbeat_interval: 3_600_000 } });
  ws.serverSend({
    op: 0,
    t: 'READY',
    s: 1,
    d: { session_id: 's1', resume_gateway_url: 'wss://resume.example', user: BOT_USER, guilds: [] },
  });
  return ws;
}

// Starts the relay. With withGateway, answers its gateway connection and
// waits until /healthz shows Discord ready (listen no longer waits for it).
async function start(t, env, { withGateway = false, options = {} } = {}) {
  const logs = [];
  const relay = await startRelay(env, {
    log: (...a) => logs.push(a.join(' ')),
    WebSocketImpl: FakeWebSocket,
    ...options,
  });
  t.after(() => relay.stop());
  const url = (p) => `http://127.0.0.1:${relay.port}${p}`;
  const get = async (p) => {
    const r = await fetch(url(p));
    return { status: r.status, body: await r.json() };
  };
  let ws = null;
  if (withGateway) {
    ws = await connectGateway();
    for (let i = 0; i < 100; i++) {
      if ((await get('/healthz')).body.platforms.discord === 'ready') break;
      await flush();
    }
    assert.strictEqual((await get('/healthz')).body.platforms.discord, 'ready');
  }
  return { relay, ws, logs, url, get };
}

async function newSession(url) {
  return (await fetch(url('/v1/sessions'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ owner: 'Ann', title: 't' }),
  })).json();
}

function linkFor(url, s, platform, kind = 'group') {
  return fetch(url(`/v1/sessions/${s.id}/links`), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + s.secret },
    body: JSON.stringify({ platform, kind }),
  });
}

test('relay starts with only telegram vars', async (t) => {
  const f = await fakes(t);
  const { get } = await start(t, { ...f.base, ...f.telegramEnv });
  assert.deepStrictEqual((await get('/healthz')).body, { ok: true, platforms: { telegram: 'ready' } });
  assert.deepStrictEqual((await get('/v1/platforms')).body, { platforms: ['telegram'] });
  assert.strictEqual(FakeWebSocket.instances.length, 0);
});

test('relay starts with only discord vars (fake gateway)', async (t) => {
  const f = await fakes(t);
  const { get, url } = await start(t, { ...f.base, ...f.discordEnv }, { withGateway: true });
  assert.deepStrictEqual((await get('/healthz')).body, { ok: true, platforms: { discord: 'ready' } });
  assert.deepStrictEqual((await get('/v1/platforms')).body, { platforms: ['discord'] });
  // The gateway URL came from the fake's /gateway/bot.
  assert.match(FakeWebSocket.instances[0].url, /^wss:\/\/gateway\.discord\.gg/);

  const s = await (await fetch(url('/v1/sessions'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ owner: 'Ann', title: 't' }),
  })).json();
  const link = await (await fetch(url(`/v1/sessions/${s.id}/links`), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + s.secret },
    body: JSON.stringify({ platform: 'discord', kind: 'group' }),
  })).json();
  assert.strictEqual(link.say, `@OneTagAi connect ${link.code}`);
  assert.strictEqual(link.botName, 'OneTagAi');
  assert.match(link.url, /^https:\/\/discord\.com\/oauth2\/authorize\?client_id=1579778312211927062&scope=bot&/);
});

test('with DISCORD_CLIENT_SECRET the group link is the one-click link, the dm stays typed, and /discord/oauth binds', async (t) => {
  const f = await fakes(t);
  const CHANNEL = '1300000000000000011';
  const GUILD = '1300000000000000010';
  f.discord.channels[CHANNEL] = { id: CHANNEL, type: 0, name: 'general', guild_id: GUILD };
  f.discord.tokenResponse = {
    access_token: 'ACCESS',
    token_type: 'Bearer',
    guild: { id: GUILD, name: 'Team' },
    webhook: { id: '1300000000000000900', token: 'WH-TOKEN', channel_id: CHANNEL, guild_id: GUILD },
  };
  const { url, logs } = await start(t, { ...f.base, ...f.discordEnv, DISCORD_CLIENT_SECRET: 'SECRET' }, { withGateway: true });
  const s = await newSession(url);
  const group = await (await linkFor(url, s, 'discord', 'group')).json();
  const redirect = encodeURIComponent('https://bot.onetagai.com/discord/oauth');
  assert.strictEqual(
    group.url,
    `https://discord.com/oauth2/authorize?client_id=${APP_ID}&scope=bot+webhook.incoming&permissions=274877975616&response_type=code&redirect_uri=${redirect}&state=group.${group.code}`,
  );
  assert.strictEqual(group.say, `@OneTagAi connect ${group.code}`);
  const dm = await (await linkFor(url, s, 'discord', 'dm')).json();
  assert.strictEqual(dm.url, `https://discord.com/users/${APP_ID}`);
  assert.strictEqual(dm.say, `connect ${dm.code}`);

  const res = await fetch(url(`/discord/oauth?code=OAUTH-CODE-main&state=group.${group.code}&guild_id=${GUILD}&permissions=274877975616&iss=x`));
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.strictEqual(await res.text(), 'Connected. OneTag posted in #general on Team. You can close this page.\n');
  const [ex] = f.discord.callsTo('POST /oauth2/token');
  assert.strictEqual(ex.headers.authorization, 'Basic ' + Buffer.from(`${APP_ID}:SECRET`).toString('base64'));
  assert.strictEqual(ex.body.redirect_uri, 'https://bot.onetagai.com/discord/oauth');
  assert.strictEqual(f.discord.callsTo('DELETE /webhooks/:id/:token').length, 1);
  const all = logs.join('\n');
  assert.strictEqual(ex.body.code, 'OAUTH-CODE-main');
  for (const secret of ['SECRET', 'ACCESS', 'WH-TOKEN', 'OAUTH-CODE-main', group.code]) assert.ok(!all.includes(secret), all);
});

test('DISCORD_REDIRECT_URI overrides the callback address', async (t) => {
  const f = await fakes(t);
  const env = { ...f.base, ...f.discordEnv, DISCORD_CLIENT_SECRET: 'SECRET', DISCORD_REDIRECT_URI: 'https://example.com/cb' };
  const { url } = await start(t, env, { withGateway: true });
  const s = await newSession(url);
  const group = await (await linkFor(url, s, 'discord', 'group')).json();
  assert.strictEqual(new URL(group.url).searchParams.get('redirect_uri'), 'https://example.com/cb');
});

test('an unusable DISCORD_REDIRECT_URI is logged and Discord runs without the one-click link', async (t) => {
  const f = await fakes(t);
  const env = { ...f.base, ...f.discordEnv, DISCORD_CLIENT_SECRET: 'SECRET', DISCORD_REDIRECT_URI: 'http://example.com/cb' };
  const { url, logs } = await start(t, env, { withGateway: true });
  assert.ok(
    logs.includes('onetag relay: discord one-click links disabled: DISCORD_REDIRECT_URI is not a valid https URL'),
    logs.join('\n'),
  );
  const s = await newSession(url);
  const group = await (await linkFor(url, s, 'discord', 'group')).json();
  assert.match(group.url, /&scope=bot&permissions=274877975616$/);
  assert.strictEqual((await fetch(url('/discord/oauth?code=a&state=b'))).status, 404);
});

test('without DISCORD_CLIENT_SECRET there is no /discord/oauth', async (t) => {
  const f = await fakes(t);
  const { url } = await start(t, { ...f.base, ...f.discordEnv }, { withGateway: true });
  assert.strictEqual((await fetch(url('/discord/oauth?code=a&state=b'))).status, 404);
});

test('relay starts with both', async (t) => {
  const f = await fakes(t);
  const { get } = await start(t, { ...f.base, ...f.telegramEnv, ...f.discordEnv }, { withGateway: true });
  assert.deepStrictEqual((await get('/healthz')).body, {
    ok: true,
    platforms: { telegram: 'ready', discord: 'ready' },
  });
  assert.deepStrictEqual((await get('/v1/platforms')).body, { platforms: ['telegram', 'discord'] });
});

test('DISCORD_GATEWAY_URL overrides the gateway address', async (t) => {
  const f = await fakes(t);
  await start(t, { ...f.base, ...f.discordEnv, DISCORD_GATEWAY_URL: 'wss://fake.example' }, { withGateway: true });
  assert.match(FakeWebSocket.instances[0].url, /^wss:\/\/fake\.example\//);
});

test('one var of a pair set fails with that var\'s name', async (t) => {
  const f = await fakes(t);
  const cases = [
    [{ TELEGRAM_BOT_TOKEN: 'TEST' }, 'TELEGRAM_BOT_USERNAME'],
    [{ TELEGRAM_BOT_USERNAME: TG_BOT }, 'TELEGRAM_BOT_TOKEN'],
    [{ DISCORD_BOT_TOKEN: 'TEST' }, 'DISCORD_APPLICATION_ID'],
    [{ DISCORD_APPLICATION_ID: APP_ID }, 'DISCORD_BOT_TOKEN'],
    [{ DISCORD_APPLICATION_ID: APP_ID, DISCORD_BOT_TOKEN: ' \t ' }, 'DISCORD_BOT_TOKEN'],
    [{ ...f.discordEnv, TELEGRAM_BOT_TOKEN: 'TEST' }, 'TELEGRAM_BOT_USERNAME'],
  ];
  for (const [vars, name] of cases) {
    await assert.rejects(startRelay({ ...f.base, ...vars }, { log: () => {}, WebSocketImpl: FakeWebSocket }), {
      message: `missing required environment variable(s): ${name}`,
    });
  }
  for (const admin of [undefined, '', '   ']) {
    await assert.rejects(startRelay({ PORT: '0', DATA_DIR: f.dir, ADMIN_TOKEN: admin, ...f.telegramEnv }, { log: () => {} }), {
      message: 'missing required environment variable(s): ADMIN_TOKEN',
    });
  }
  assert.strictEqual(FakeWebSocket.instances.length, 0);
});

test('no platform fails with the exact text', async (t) => {
  const f = await fakes(t);
  await assert.rejects(startRelay({ ...f.base }, { log: () => {} }), { message: NO_PLATFORM });
  // Whitespace-only values count as unset.
  await assert.rejects(
    startRelay({ ...f.base, TELEGRAM_BOT_TOKEN: ' ', TELEGRAM_BOT_USERNAME: '\n', DISCORD_BOT_TOKEN: '  ' }, { log: () => {} }),
    { message: NO_PLATFORM },
  );
  // The OAuth vars alone do not configure a platform.
  await assert.rejects(
    startRelay({ ...f.base, DISCORD_CLIENT_SECRET: 'x', DISCORD_REDIRECT_URI: 'https://r.example' }, { log: () => {} }),
    { message: NO_PLATFORM },
  );
});

test('discord without a WebSocket global fails with the flag hint', async (t) => {
  const f = await fakes(t);
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  delete globalThis.WebSocket;
  try {
    await assert.rejects(startRelay({ ...f.base, ...f.discordEnv }, { log: () => {} }), { message: NO_WEBSOCKET });
  } finally {
    if (saved) Object.defineProperty(globalThis, 'WebSocket', saved);
  }
});

test('with telegram configured, an unusable discord is disabled with its reason and telegram runs', async (t) => {
  const f = await fakes(t);
  const cases = [
    [{ DISCORD_BOT_TOKEN: 'TEST' }, {}, 'missing required environment variable(s): DISCORD_APPLICATION_ID'],
    [{ DISCORD_BOT_TOKEN: 'TEST', DISCORD_APPLICATION_ID: '   ' }, {}, 'missing required environment variable(s): DISCORD_APPLICATION_ID'],
    [f.discordEnv, { WebSocketImpl: undefined }, NO_WEBSOCKET],
    [f.discordEnv, { WebSocketImpl: {} }, NO_WEBSOCKET],
  ];
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  delete globalThis.WebSocket;
  t.after(() => {
    if (saved) Object.defineProperty(globalThis, 'WebSocket', saved);
  });
  for (const [vars, options, reason] of cases) {
    const { relay, get, logs, url } = await start(t, { ...f.base, ...f.telegramEnv, ...vars }, { options });
    const health = await get('/healthz');
    assert.strictEqual(health.status, 200);
    assert.deepStrictEqual(health.body, { ok: true, platforms: { telegram: 'ready', discord: `disabled: ${reason}` } });
    assert.deepStrictEqual((await get('/v1/platforms')).body, { platforms: ['telegram'] });
    assert.deepStrictEqual(
      logs.filter((l) => l.includes('discord')),
      [`onetag relay: discord disabled: ${reason}`],
    );
    const s = await newSession(url);
    assert.strictEqual((await linkFor(url, s, 'telegram')).status, 200);
    assert.strictEqual((await linkFor(url, s, 'discord')).status, 400);
    await relay.stop();
  }
  assert.strictEqual(FakeWebSocket.instances.length, 0);
});

test('a fatal gateway close leaves the relay serving and healthz shows stopped: 4014 Disallowed intent(s)', async (t) => {
  const f = await fakes(t);
  const { get, ws, url } = await start(t, { ...f.base, ...f.telegramEnv, ...f.discordEnv }, { withGateway: true });
  ws.serverClose(4014, 'Disallowed intent(s)');
  await flush();
  const health = await get('/healthz');
  assert.strictEqual(health.status, 200);
  assert.deepStrictEqual(health.body, {
    ok: true,
    platforms: { telegram: 'ready', discord: 'stopped: 4014 Disallowed intent(s)' },
  });
  // Telegram still works; Discord links are refused while it is stopped.
  const s = await (await fetch(url('/v1/sessions'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ owner: 'Ann', title: 't' }),
  })).json();
  const linkFor = (platform) =>
    fetch(url(`/v1/sessions/${s.id}/links`), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + s.secret },
      body: JSON.stringify({ platform, kind: 'group' }),
    });
  assert.strictEqual((await linkFor('telegram')).status, 200);
  const dc = await linkFor('discord');
  assert.strictEqual(dc.status, 503);
  assert.deepStrictEqual(await dc.json(), { error: 'platform_unavailable' });
  // No reconnect was attempted after the fatal close.
  assert.strictEqual(FakeWebSocket.instances.length, 1);
});

test('a 401 at discord start is logged, never exits, and telegram keeps serving', async (t) => {
  const f = await fakes(t);
  f.discord.respond('GET /gateway/bot', () => ({ status: 401, body: { message: '401: Unauthorized', code: 0 } }));
  const { get, logs } = await start(t, { ...f.base, ...f.telegramEnv, ...f.discordEnv });
  let health;
  for (let i = 0; i < 100; i++) {
    health = await get('/healthz');
    if (health.body.platforms.discord !== 'connecting') break;
    await flush();
  }
  assert.strictEqual(health.status, 200);
  assert.strictEqual(health.body.ok, true);
  assert.strictEqual(health.body.platforms.telegram, 'ready');
  assert.strictEqual(health.body.platforms.discord, 'stopped: 401 token rejected');
  assert.ok(logs.includes('onetag relay: discord: discord token rejected'), logs.join('\n'));
});

test('a rejected discord start without a stopped gateway shows failed: and refuses discord links', async (t) => {
  const f = await fakes(t);
  // A gateway that saw READY, then whose start rejected while it still reads
  // "resuming": only the state wrapper turns that into "failed: boom".
  const createGateway = ({ onDispatch }) => ({
    start: async () => {
      await onDispatch('READY', { user: BOT_USER, guilds: [] });
      throw new Error('boom');
    },
    stop: async () => {},
    state: () => 'resuming',
  });
  const { get, logs, url } = await start(t, { ...f.base, ...f.telegramEnv, ...f.discordEnv }, { options: { createGateway } });
  await flush();
  assert.deepStrictEqual((await get('/healthz')).body, { ok: true, platforms: { telegram: 'ready', discord: 'failed: boom' } });
  assert.ok(logs.includes('onetag relay: discord: boom'), logs.join('\n'));
  const s = await newSession(url);
  const dc = await linkFor(url, s, 'discord');
  assert.strictEqual(dc.status, 503);
  assert.deepStrictEqual(await dc.json(), { error: 'platform_unavailable' });
  assert.strictEqual((await linkFor(url, s, 'telegram')).status, 200);
});

test('listen does not wait for discord READY; links are 503 until it arrives', async (t) => {
  const f = await fakes(t);
  const { get, url } = await start(t, { ...f.base, ...f.telegramEnv, ...f.discordEnv });
  assert.deepStrictEqual((await get('/healthz')).body, { ok: true, platforms: { telegram: 'ready', discord: 'connecting' } });
  const s = await newSession(url);
  assert.strictEqual((await linkFor(url, s, 'discord')).status, 503);
  await connectGateway();
  let state;
  for (let i = 0; i < 100 && state !== 'ready'; i++) {
    state = (await get('/healthz')).body.platforms.discord;
    await flush();
  }
  assert.strictEqual(state, 'ready');
  assert.strictEqual((await linkFor(url, s, 'discord')).status, 200);
});

test('stop while discord start is pending closes the gateway and logs nothing about discord', async (t) => {
  const f = await fakes(t);
  const { relay, logs } = await start(t, { ...f.base, ...f.discordEnv });
  for (let i = 0; i < 100 && !FakeWebSocket.instances.length; i++) await flush();
  const ws = FakeWebSocket.instances[0];
  ws.serverOpen();
  await relay.stop();
  await flush();
  assert.strictEqual(ws.closedWith, 1000);
  assert.deepStrictEqual(logs.filter((l) => /discord/.test(l)), []);
});

test('stop closes the discord gateway', async (t) => {
  const f = await fakes(t);
  const { relay, ws } = await start(t, { ...f.base, ...f.discordEnv }, { withGateway: true });
  await relay.stop();
  assert.strictEqual(ws.closedWith, 1000);
  assert.strictEqual(relay.server.listening, false);
});

test('a code the telegram bot posts can be claimed through the relay API', async (t) => {
  const f = await fakes(t);
  const { url } = await start(t, { ...f.base, ...f.telegramEnv });
  const s = await newSession(url);
  f.telegram.members.set('-100:1', 'administrator'); // only an admin or the adder gets a code
  f.telegram.push({
    message: {
      message_id: 1,
      date: 1700000000,
      chat: { id: -100, type: 'group', title: 'Team' },
      from: { id: 1, is_bot: false, first_name: 'Bob' },
      text: '/connect',
    },
  });
  let code = null;
  for (let i = 0; i < 200 && !code; i++) {
    const m = f.telegram.sent.map((b) => /onetagai connect (\S+)/.exec(b.text)).find(Boolean);
    code = m && m[1];
    if (!code) await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(code, 'the bot posted no code');
  const r = await fetch(url(`/v1/sessions/${s.id}/claims`), {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + s.secret },
    body: JSON.stringify({ code }),
  });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(await r.json(), { ok: true, chat: { platform: 'telegram', id: '-100', kind: 'group', title: 'Team' } });
});

const SLACK_ENV = {
  SLACK_CLIENT_ID: '111.222',
  SLACK_CLIENT_SECRET: 'slack-client-secret',
  SLACK_SIGNING_SECRET: 'slack-signing-secret',
};

test('relay starts with only slack vars and serves the install route on PUBLIC_URL', async (t) => {
  const f = await fakes(t);
  const { get, url } = await start(t, {
    ...f.base,
    ...SLACK_ENV,
    PUBLIC_URL: 'https://relay.example',
    SLACK_AUTHORIZE_URL: 'https://slack.example/authorize',
  });
  assert.deepStrictEqual((await get('/healthz')).body, { ok: true, platforms: { slack: 'ready' } });
  assert.deepStrictEqual((await get('/v1/platforms')).body, { platforms: ['slack'] });
  const res = await fetch(url('/slack/install'), { redirect: 'manual' });
  assert.strictEqual(res.status, 302);
  const to = new URL(res.headers.get('location'));
  assert.strictEqual(to.origin + to.pathname, 'https://slack.example/authorize');
  assert.strictEqual(to.searchParams.get('redirect_uri'), 'https://relay.example/slack/oauth');
  const s = await newSession(url);
  const link = await (await linkFor(url, s, 'slack')).json();
  assert.strictEqual(link.url, 'https://relay.example/slack/install');
  assert.strictEqual(link.say, `@OneTagAi connect ${link.code}`);
});

test('PUBLIC_URL defaults to https://bot.onetagai.com; all three platforms are listed in order', async (t) => {
  const f = await fakes(t);
  const { get, url } = await start(t, { ...f.base, ...f.telegramEnv, ...f.discordEnv, ...SLACK_ENV }, { withGateway: true });
  assert.deepStrictEqual((await get('/v1/platforms')).body, { platforms: ['telegram', 'discord', 'slack'] });
  const s = await newSession(url);
  const link = await (await linkFor(url, s, 'slack', 'dm')).json();
  assert.strictEqual(link.url, 'https://bot.onetagai.com/slack/install');
  assert.strictEqual(link.say, `connect ${link.code}`);
});

test('a half-set slack config disables slack only; alone it is the error', async (t) => {
  const f = await fakes(t);
  const { get, logs, url } = await start(t, { ...f.base, ...f.telegramEnv, SLACK_CLIENT_ID: 'x', SLACK_SIGNING_SECRET: 'y' });
  const reason = 'missing required environment variable(s): SLACK_CLIENT_SECRET';
  assert.deepStrictEqual((await get('/healthz')).body, { ok: true, platforms: { telegram: 'ready', slack: `disabled: ${reason}` } });
  assert.ok(logs.some((l) => l.includes(`slack disabled: ${reason}`)));
  assert.strictEqual((await fetch(url('/slack/install'), { redirect: 'manual' })).status, 404);
  await assert.rejects(startRelay({ ...f.base, SLACK_CLIENT_ID: 'x' }, { log: () => {} }), {
    message: 'missing required environment variable(s): SLACK_CLIENT_SECRET, SLACK_SIGNING_SECRET',
  });
});

test('a PUBLIC_URL that is not a plain https origin disables slack; the other platforms run', async (t) => {
  const f = await fakes(t);
  const reason = 'disabled: PUBLIC_URL is not a valid https URL';
  for (const bad of ['http://relay.example', 'https://relay.example/sub', 'https://relay.example/?x=1', 'https://u:p@relay.example', 'not a url', 'ftp://relay.example']) {
    await t.test(bad, async (tt) => {
      const { get } = await start(tt, { ...f.base, ...f.telegramEnv, ...SLACK_ENV, PUBLIC_URL: bad });
      assert.deepStrictEqual((await get('/healthz')).body.platforms, { telegram: 'ready', slack: reason });
    });
  }
  for (const good of ['https://relay.example/', 'http://127.0.0.1:8787', 'http://localhost:9000']) {
    await t.test(good, async (tt) => {
      const { get } = await start(tt, { ...f.base, ...SLACK_ENV, PUBLIC_URL: good });
      assert.deepStrictEqual((await get('/healthz')).body.platforms, { slack: 'ready' });
    });
  }
  await assert.rejects(startRelay({ ...f.base, ...SLACK_ENV, PUBLIC_URL: 'http://x.example' }, { log: () => {} }), {
    message: 'PUBLIC_URL is not a valid https URL',
  });
});

test('SLACK_PLAIN_TEXT=1 makes the bot post `text` instead of `markdown_text`', async (t) => {
  const { createFakeSlack, postEvent } = require('./fake-slack');
  const f = await fakes(t);
  const slack = await createFakeSlack();
  t.after(() => slack.close());
  slack.tokens['xoxb-main'] = { teamId: 'T0MAIN', botUserId: 'U0BOT' };
  slack.channels['T0MAIN:C0GEN'] = { id: 'C0GEN', name: 'general' };
  slack.oauth.code1 = { ok: true, access_token: 'xoxb-main', bot_user_id: 'U0BOT', team: { id: 'T0MAIN', name: 'Main' } };
  const { url } = await start(t, { ...f.base, ...SLACK_ENV, SLACK_PLAIN_TEXT: '1', SLACK_API_BASE: slack.url + '/api' });
  const res = await fetch(url('/slack/install'), { redirect: 'manual' });
  const state = new URL(res.headers.get('location')).searchParams.get('state');
  assert.strictEqual((await fetch(url(`/slack/oauth?code=code1&state=${state}`))).status, 200);
  const payload = {
    team_id: 'T0MAIN',
    type: 'event_callback',
    event_id: 'Ev1',
    event: { type: 'member_joined_channel', user: 'U0BOT', channel: 'C0GEN', channel_type: 'C' },
  };
  assert.strictEqual((await postEvent(url(''), payload, { secret: SLACK_ENV.SLACK_SIGNING_SECRET })).status, 200);
  for (let i = 0; i < 200 && !slack.posted.length; i++) await new Promise((r) => setTimeout(r, 10));
  assert.match(slack.posted[0].text, /^Hi, I'm OneTag\./);
  assert.strictEqual(slack.posted[0].markdown_text, undefined);
});
