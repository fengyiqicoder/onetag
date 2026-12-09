'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createFakeDiscordRest, FakeWebSocket } = require('./fake-discord');
const { createDiscordRest } = require('../lib/relay/discord-rest');
const { createDiscord } = require('../lib/relay/discord');
const { createDiscordOAuth } = require('../lib/relay/discord-oauth');
const { createStore } = require('../lib/relay/store');
const { createHub } = require('../lib/relay/hub');
const { createLimiter } = require('../lib/relay/ratelimit');
const { createServer } = require('../lib/relay/server');

const APP_ID = '1579778312211927062';
const SECRET = 'CLIENT-SECRET-shh';
const REDIRECT = 'https://bot.onetagai.com/discord/oauth';
const BOT_USER = { id: APP_ID, username: 'OneTagAi', bot: true };
const GUILD = '1300000000000000010';
const CHANNEL = '1300000000000000011';
const CHANNEL_B = '1300000000000000013';
const VOICE = '1300000000000000014';
const WEBHOOK_ID = '1300000000000000900';
const WEBHOOK_TOKEN = 'WEBHOOK-TOKEN-abc_123';
const ACCESS = 'ACCESS-TOKEN-xyz';
const REFRESH = 'REFRESH-TOKEN-xyz';
const OAUTH_CODE = 'OAUTH-CODE-qwe';

const ANNOUNCE =
  'Connected to Ann\'s session "billing bug". Just ask here: the session answers when a message is meant for it, and mentioning @OneTagAi always works. I read messages in this channel for context, starting with the last 50. For mentions only, send: @OneTagAi mentions only';
const DID_NOT_FINISH = 'Discord did not finish the authorization. Open the link again.';
const INVALID = "This link isn't valid.";
const USED = 'This link has already been used.';
const EXPIRED = 'This link has expired. Ask the owner for a new one.';
const TOO_MANY = 'Too many requests, try again in a minute. Or ask your session for the line to send in the channel.';
const USED_UP = 'This link is used up. Ask the owner for a new one.';
const BOUND_ELSEWHERE = 'This chat is already connected to another session. Disconnect it first.';

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

// A Discord connector on the fake REST server and a FakeWebSocket gateway,
// in a guild "Team" with #general and #random, plus the OAuth callback.
async function setup(t, { guildCreate = true, oauthOptions = {} } = {}) {
  FakeWebSocket.instances = [];
  const clock = { t: 1_000_000 };
  const now = () => clock.t;
  const fake = await createFakeDiscordRest();
  fake.me = BOT_USER;
  fake.tokenResponse = {
    token_type: 'Bearer',
    access_token: ACCESS,
    refresh_token: REFRESH,
    expires_in: 604800,
    scope: 'bot webhook.incoming',
    guild: { id: GUILD, name: 'Team' },
    webhook: { id: WEBHOOK_ID, token: WEBHOOK_TOKEN, channel_id: CHANNEL, guild_id: GUILD, type: 1 },
  };
  fake.channels[CHANNEL] = { id: CHANNEL, type: 0, name: 'general', guild_id: GUILD };
  fake.channels[CHANNEL_B] = { id: CHANNEL_B, type: 0, name: 'random', guild_id: GUILD };
  fake.channels[VOICE] = { id: VOICE, type: 2, name: 'Lounge', guild_id: GUILD };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onetag-dco-'));
  const store = createStore(path.join(dir, 'store.json'), { now });
  const hub = createHub({ now });
  const limiter = createLimiter({ now, sleep: async (ms) => (clock.t += ms) });
  const logs = [];
  const log = (...args) => logs.push(args.join(' '));
  const rest = createDiscordRest({ token: 'BOT-TOKEN', apiBase: fake.url, sleep: async () => {}, log });
  const dc = createDiscord({
    token: 'BOT-TOKEN',
    applicationId: APP_ID,
    store,
    hub,
    limiter,
    rest,
    WebSocketImpl: FakeWebSocket,
    oauth: { redirectUri: REDIRECT },
    log,
    now,
  });
  const started = dc.start();
  for (let i = 0; i < 50 && !FakeWebSocket.instances.length; i++) await flush();
  const ws = FakeWebSocket.instances[0];
  ws.serverOpen();
  ws.serverSend({ op: 10, d: { heartbeat_interval: 3_600_000 } });
  ws.serverSend({
    op: 0,
    t: 'READY',
    s: 1,
    d: { session_id: 's1', resume_gateway_url: 'wss://resume.example', user: BOT_USER, guilds: [] },
  });
  await started;
  if (guildCreate) {
    ws.serverSend({
      op: 0,
      t: 'GUILD_CREATE',
      s: 2,
      d: {
        id: GUILD,
        name: 'Team',
        roles: [{ id: GUILD, name: '@everyone' }],
        channels: [
          { id: CHANNEL, type: 0, name: 'general' },
          { id: CHANNEL_B, type: 0, name: 'random' },
        ],
        threads: [],
      },
    });
    await flush();
  }
  const oauth = createDiscordOAuth({
    applicationId: APP_ID,
    clientSecret: SECRET,
    redirectUri: REDIRECT,
    apiBase: fake.url,
    rest,
    discord: dc,
    store,
    log,
    now,
    ...oauthOptions,
  });
  t.after(async () => {
    await dc.stop();
    await fake.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const session = store.createSession({ owner: 'Ann', title: 'billing bug' });
  const callback = (params, ip = '203.0.113.1') =>
    oauth.handle(new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined)), { ip });
  const groupParams = (code, extra = {}) => ({
    code: OAUTH_CODE,
    state: `group.${code}`,
    guild_id: GUILD,
    permissions: '274877975616',
    iss: 'https://discord.com',
    ...extra,
  });
  const texts = () => fake.sent.map((m) => m.body.content);
  return { clock, fake, store, hub, dc, oauth, logs, sid: session.id, callback, groupParams, texts };
}

test('group callback exchanges the code with basic auth, deletes the webhook, binds the channel and returns the connected text', async (t) => {
  const c = await setup(t);
  const code = c.store.createLink(c.sid, 'group');
  const res = await c.callback(c.groupParams(code));
  assert.deepStrictEqual(res, {
    status: 200,
    text: 'Connected. OneTag posted in #general on Team. You can close this page.',
  });
  const [ex] = c.fake.callsTo('POST /oauth2/token');
  assert.strictEqual(ex.headers.authorization, 'Basic ' + Buffer.from(`${APP_ID}:${SECRET}`).toString('base64'));
  assert.match(ex.headers['content-type'], /^application\/x-www-form-urlencoded/);
  assert.deepStrictEqual(ex.body, { grant_type: 'authorization_code', code: OAUTH_CODE, redirect_uri: REDIRECT });
  const del = c.fake.callsTo('DELETE /webhooks/:id/:token');
  assert.strictEqual(del.length, 1);
  assert.strictEqual(del[0].path, `/webhooks/${WEBHOOK_ID}/${WEBHOOK_TOKEN}`);
  assert.strictEqual(del[0].headers.authorization, undefined);
  // The webhook is gone before the bot announces in the channel.
  assert.ok(c.fake.calls.indexOf(del[0]) < c.fake.calls.findIndex((x) => x.method === 'POST' && x.path.endsWith('/messages')));
  assert.strictEqual(c.store.bindingFor('discord', CHANNEL).sessionId, c.sid);
  assert.strictEqual(c.store.bindingsOn('discord').find((b) => b.chatId === CHANNEL).guildId, GUILD);
  await c.dc.idle();
  assert.deepStrictEqual(c.texts(), [ANNOUNCE]);
  assert.deepStrictEqual(c.store.useLink(code, 'group'), { error: 'used' });
  // Nothing with the bearer token was called.
  assert.ok(!c.fake.calls.some((x) => String(x.headers.authorization || '').startsWith('Bearer')));
});

test('group callback names the server from the token answer when the guild has not arrived yet', async (t) => {
  const c = await setup(t, { guildCreate: false });
  c.fake.tokenResponse.guild.name = 'New Server';
  const code = c.store.createLink(c.sid, 'group');
  const res = await c.callback(c.groupParams(code));
  assert.deepStrictEqual(res, {
    status: 200,
    text: 'Connected. OneTag posted in #general on New Server. You can close this page.',
  });
});

test('an unknown server name is left out and an unknown channel name becomes the channel id', async (t) => {
  const c = await setup(t, { guildCreate: false });
  delete c.fake.tokenResponse.guild.name;
  c.fake.channels[CHANNEL] = { id: CHANNEL, type: 0, guild_id: GUILD };
  const code = c.store.createLink(c.sid, 'group');
  assert.deepStrictEqual(await c.callback(c.groupParams(code)), {
    status: 200,
    text: `Connected. OneTag posted in #${CHANNEL}. You can close this page.`,
  });
});

test('a server in the redirect that differs from the token answer has its own text', async (t) => {
  const c = await setup(t);
  const code = c.store.createLink(c.sid, 'group');
  const WRONG = 'The channel Discord reported is not in the server you picked. Open the link again.';
  assert.deepStrictEqual(await c.callback(c.groupParams(code, { guild_id: '1300000000000000099' })), { status: 400, text: WRONG });
  // The webhook's server differs from the channel's.
  c.fake.tokenResponse.webhook.guild_id = '1300000000000000099';
  assert.deepStrictEqual(await c.callback(c.groupParams(code, { guild_id: undefined })), { status: 400, text: WRONG });
  assert.deepStrictEqual(c.store.peekLink(code, 'group'), { sessionId: c.sid });
  assert.strictEqual(c.fake.callsTo('DELETE /webhooks/:id/:token').length, 2);
});

test('the page does not wait for a slow first announcement', async (t) => {
  const c = await setup(t, { oauthOptions: { announceWaitMs: 20 } });
  c.fake.respond('POST /channels/:id/messages', () => new Promise(() => {}));
  const code = c.store.createLink(c.sid, 'group');
  const started = Date.now();
  assert.deepStrictEqual(await c.callback(c.groupParams(code)), {
    status: 200,
    text: "Connected to #general on Team. OneTag's first message there is on its way. You can close this page.",
  });
  assert.ok(Date.now() - started < 2000);
  assert.strictEqual(c.store.bindingFor('discord', CHANNEL).sessionId, c.sid);
});

test('the webhook delete is one quick call, retried once in the background after the page', async (t) => {
  const c = await setup(t);
  const seen = [];
  c.fake.respond('DELETE /webhooks/:id/:token', () => {
    seen.push(Date.now());
    return seen.length === 1 ? { status: 500, body: { message: 'x', code: 0 } } : { status: 204 };
  });
  const code = c.store.createLink(c.sid, 'group');
  const res = await c.callback(c.groupParams(code));
  assert.strictEqual(res.status, 200);
  assert.ok(c.logs.some((l) => new RegExp(`could not delete the install webhook ${WEBHOOK_ID} \\(500`).test(l)), c.logs.join('\n'));
  await c.oauth.idle();
  assert.strictEqual(c.fake.callsTo('DELETE /webhooks/:id/:token').length, 2);
  assert.strictEqual(c.fake.callsTo('DELETE /webhooks/:id/:token')[1].headers.authorization, undefined);
  assert.ok(c.logs.includes(`discord oauth: deleted the install webhook ${WEBHOOK_ID} on the second try`), c.logs.join('\n'));
  assert.ok(!c.logs.join('\n').includes(WEBHOOK_TOKEN));
});

test('a background delete retry that fails again is logged without secrets', async (t) => {
  const c = await setup(t);
  c.fake.respond('DELETE /webhooks/:id/:token', () => ({ status: 403, body: { message: `nope ${WEBHOOK_TOKEN}`, code: 50013 } }));
  const code = c.store.createLink(c.sid, 'group');
  assert.strictEqual((await c.callback(c.groupParams(code))).status, 200);
  await c.oauth.idle();
  assert.strictEqual(c.fake.callsTo('DELETE /webhooks/:id/:token').length, 2);
  assert.ok(c.logs.includes(`discord oauth: could not delete the install webhook ${WEBHOOK_ID} on the second try (403 50013)`), c.logs.join('\n'));
  assert.ok(!c.logs.join('\n').includes(WEBHOOK_TOKEN));
});

test('a token exchange that hangs is cut off: did-not-finish, and the link still works', async (t) => {
  const c = await setup(t, {
    oauthOptions: {
      callTimeoutMs: 30,
      fetch: (url, init) =>
        new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason))),
    },
  });
  const code = c.store.createLink(c.sid, 'group');
  assert.deepStrictEqual(await c.callback(c.groupParams(code)), { status: 502, text: DID_NOT_FINISH });
  assert.deepStrictEqual(c.store.peekLink(code, 'group'), { sessionId: c.sid });
  assert.ok(c.logs.some((l) => /token exchange failed \(timeout\)/.test(l)), c.logs.join('\n'));
});

test('a 429 from the token endpoint is not retried and pauses exchanges', async (t) => {
  const c = await setup(t);
  c.fake.respond('POST /oauth2/token', () => ({ status: 429, body: { message: 'rate limited', retry_after: 5, global: false } }));
  const code = c.store.createLink(c.sid, 'group');
  assert.deepStrictEqual(await c.callback(c.groupParams(code)), { status: 429, text: TOO_MANY });
  assert.strictEqual(c.fake.callsTo('POST /oauth2/token').length, 1);
  c.fake.respond('POST /oauth2/token', null);
  c.clock.t += 30 * 1000;
  assert.deepStrictEqual(await c.callback(c.groupParams(code)), { status: 429, text: TOO_MANY });
  assert.strictEqual(c.fake.callsTo('POST /oauth2/token').length, 1);
  c.clock.t += 31 * 1000;
  assert.strictEqual((await c.callback(c.groupParams(code))).status, 200);
});

test('one link code gets at most 3 exchanges, then it is used up and deleted', async (t) => {
  const c = await setup(t);
  c.fake.respond('POST /oauth2/token', () => ({ status: 400, body: { error: 'invalid_grant' } }));
  const code = c.store.createLink(c.sid, 'group');
  for (let i = 0; i < 3; i++) {
    assert.deepStrictEqual(await c.callback(c.groupParams(code, { code: 'junk' + i })), { status: 502, text: DID_NOT_FINISH });
  }
  assert.deepStrictEqual(c.store.peekLink(code, 'group'), { error: 'unknown' });
  c.fake.respond('POST /oauth2/token', null);
  assert.deepStrictEqual(await c.callback(c.groupParams(code)), { status: 410, text: USED_UP });
  assert.strictEqual(c.fake.callsTo('POST /oauth2/token').length, 3);
});

test('the whole relay makes at most 120 exchanges a minute', async (t) => {
  const c = await setup(t);
  c.fake.respond('POST /oauth2/token', () => ({ status: 400, body: { error: 'invalid_grant' } }));
  const codes = [];
  for (let i = 0; i < 122; i++) codes.push(c.store.createLink(c.store.createSession({ owner: 'x', title: 'y' }).id, 'group'));
  const ip = (i) => `198.51.100.${i % 200}`; // one exchange per address
  for (let i = 0; i < 120; i++) assert.strictEqual((await c.callback(c.groupParams(codes[i]), ip(i))).status, 502);
  assert.deepStrictEqual(await c.callback(c.groupParams(codes[120]), ip(120)), { status: 429, text: TOO_MANY });
  assert.strictEqual(c.fake.callsTo('POST /oauth2/token').length, 120);
  c.clock.t += 60 * 1000;
  assert.strictEqual((await c.callback(c.groupParams(codes[120]), ip(120))).status, 502);
  assert.strictEqual(c.fake.callsTo('POST /oauth2/token').length, 121);
});

test('one client address gets at most 5 exchanges a minute; another is still served', async (t) => {
  const c = await setup(t);
  c.fake.respond('POST /oauth2/token', () => ({ status: 400, body: { error: 'invalid_grant' } }));
  const codes = [];
  for (let i = 0; i < 7; i++) codes.push(c.store.createLink(c.store.createSession({ owner: 'x', title: 'y' }).id, 'group'));
  for (let i = 0; i < 5; i++) assert.strictEqual((await c.callback(c.groupParams(codes[i]), '203.0.113.7')).status, 502);
  assert.deepStrictEqual(await c.callback(c.groupParams(codes[5]), '203.0.113.7'), { status: 429, text: TOO_MANY });
  assert.strictEqual(c.fake.callsTo('POST /oauth2/token').length, 5);
  assert.strictEqual((await c.callback(c.groupParams(codes[6]), '203.0.113.8')).status, 502);
  assert.strictEqual(c.fake.callsTo('POST /oauth2/token').length, 6);
  // A minute later the first address is served again.
  c.clock.t += 60 * 1000;
  assert.strictEqual((await c.callback(c.groupParams(codes[5]), '203.0.113.7')).status, 502);
});

test('group callback with a used code says already used and never calls the token endpoint', async (t) => {
  const c = await setup(t);
  const code = c.store.createLink(c.sid, 'group');
  c.store.useLink(code, 'group');
  assert.deepStrictEqual(await c.callback(c.groupParams(code)), { status: 410, text: USED });
  assert.strictEqual(c.fake.callsTo('POST /oauth2/token').length, 0);
});

test('group callback with an expired code says expired', async (t) => {
  const c = await setup(t);
  const code = c.store.createLink(c.sid, 'group');
  c.clock.t += 15 * 60 * 1000;
  assert.deepStrictEqual(await c.callback(c.groupParams(code)), { status: 410, text: EXPIRED });
  assert.strictEqual(c.fake.callsTo('POST /oauth2/token').length, 0);
});

test('group callback with an unknown code, a dm code or a blocked session says not valid', async (t) => {
  const c = await setup(t);
  assert.deepStrictEqual(await c.callback(c.groupParams('a'.repeat(32))), { status: 400, text: INVALID });
  const dm = c.store.createLink(c.sid, 'dm');
  assert.deepStrictEqual(await c.callback(c.groupParams(dm)), { status: 400, text: INVALID });
  const code = c.store.createLink(c.sid, 'group');
  c.store.setBlocked(c.sid, true);
  assert.deepStrictEqual(await c.callback(c.groupParams(code)), { status: 400, text: INVALID });
  assert.strictEqual(c.fake.callsTo('POST /oauth2/token').length, 0);
});

test('the same code cannot bind twice even if two callbacks race', async (t) => {
  const c = await setup(t);
  c.fake.respond('POST /oauth2/token', (call) => ({
    status: 200,
    body: {
      ...c.fake.tokenResponse,
      webhook: { ...c.fake.tokenResponse.webhook, channel_id: call.body.code === 'one' ? CHANNEL : CHANNEL_B },
    },
  }));
  const code = c.store.createLink(c.sid, 'group');
  const results = await Promise.all([
    c.callback(c.groupParams(code, { code: 'one' })),
    c.callback(c.groupParams(code, { code: 'two' })),
  ]);
  assert.deepStrictEqual(results.map((r) => r.status).sort(), [200, 410]);
  assert.strictEqual(results.find((r) => r.status === 410).text, USED);
  const bound = [CHANNEL, CHANNEL_B].filter((id) => c.store.bindingFor('discord', id));
  assert.strictEqual(bound.length, 1);
  // Both webhooks are deleted.
  assert.strictEqual(c.fake.callsTo('DELETE /webhooks/:id/:token').length, 2);
});

test('error=access_denied returns the did-not-finish text', async (t) => {
  const c = await setup(t);
  const code = c.store.createLink(c.sid, 'group');
  for (const params of [
    { error: 'access_denied', error_description: 'The resource owner or authorization server denied the request', state: `group.${code}` },
    { state: `group.${code}` },
    { code: OAUTH_CODE },
  ]) {
    assert.deepStrictEqual(await c.callback(params), { status: 400, text: DID_NOT_FINISH });
  }
  assert.strictEqual(c.fake.callsTo('POST /oauth2/token').length, 0);
  assert.deepStrictEqual(c.store.peekLink(code, 'group'), { sessionId: c.sid });
});

test('bad state returns the not-valid text', async (t) => {
  const c = await setup(t);
  const code = c.store.createLink(c.sid, 'group');
  for (const state of [code, `group.${code.toUpperCase()}`, `group.${code}x`, `team.${code}`, `group.${code.slice(1)}`, '__proto__']) {
    assert.deepStrictEqual(await c.callback({ code: OAUTH_CODE, state }), { status: 400, text: INVALID }, state);
  }
  assert.strictEqual(c.fake.callsTo('POST /oauth2/token').length, 0);
});

test('a direct-message state is not supported and is never exchanged', async (t) => {
  const c = await setup(t);
  const dm = c.store.createLink(c.sid, 'dm');
  const res = await c.callback({ code: OAUTH_CODE, state: `dm.${dm}` });
  assert.strictEqual(res.status, 400);
  assert.strictEqual(
    res.text,
    "One-click direct-message links aren't supported. To message the session, send @OneTagAi a direct message with the connect line its owner gave you.",
  );
  assert.strictEqual(c.fake.callsTo('POST /oauth2/token').length, 0);
});

test('a failed token exchange returns the did-not-finish text and leaves the link unused', async (t) => {
  const c = await setup(t);
  const code = c.store.createLink(c.sid, 'group');
  c.fake.respond('POST /oauth2/token', () => ({ status: 400, body: { error: 'invalid_grant' } }));
  assert.deepStrictEqual(await c.callback(c.groupParams(code)), { status: 502, text: DID_NOT_FINISH });
  c.fake.respond('POST /oauth2/token', () => ({ status: 200, body: { access_token: ACCESS, guild: { id: GUILD } } }));
  assert.deepStrictEqual(await c.callback(c.groupParams(code)), { status: 502, text: DID_NOT_FINISH });
  assert.deepStrictEqual(c.store.peekLink(code, 'group'), { sessionId: c.sid });
  assert.strictEqual(c.store.bindingFor('discord', CHANNEL), null);
});

test('a failed webhook delete is logged without secrets and does not fail the bind', async (t) => {
  const c = await setup(t);
  c.fake.respond('DELETE /webhooks/:id/:token', () => ({ status: 500, body: { message: 'oops', code: 0 } }));
  const code = c.store.createLink(c.sid, 'group');
  const res = await c.callback(c.groupParams(code));
  assert.strictEqual(res.status, 200);
  assert.strictEqual(c.store.bindingFor('discord', CHANNEL).sessionId, c.sid);
  assert.ok(c.logs.some((l) => /could not delete the install webhook/.test(l)), c.logs.join('\n'));
  assert.ok(!c.logs.join('\n').includes(WEBHOOK_TOKEN));
});

test('a channel already bound to another session gives the bound-elsewhere text', async (t) => {
  const c = await setup(t);
  const other = c.store.createSession({ owner: 'Eve', title: 'x' });
  c.store.bind('discord', CHANNEL, other.id, { kind: 'group', title: 'Team #general', guildId: GUILD });
  const code = c.store.createLink(c.sid, 'group');
  assert.deepStrictEqual(await c.callback(c.groupParams(code)), { status: 409, text: BOUND_ELSEWHERE });
  assert.strictEqual(c.store.bindingFor('discord', CHANNEL).sessionId, other.id);
});

test('a channel the bot cannot see is refused in plain words and the link still works', async (t) => {
  const c = await setup(t, { guildCreate: false });
  c.fake.respond('GET /channels/:id', () => ({ status: 403, body: { code: 50001, message: 'Missing Access' } }));
  const code = c.store.createLink(c.sid, 'group');
  assert.deepStrictEqual(await c.callback(c.groupParams(code)), {
    status: 403,
    text: "OneTag can't see the channel you picked. Give it permission to view the channel and send messages there, then open the link again.",
  });
  assert.deepStrictEqual(c.store.peekLink(code, 'group'), { sessionId: c.sid });
  assert.strictEqual(c.fake.callsTo('DELETE /webhooks/:id/:token').length, 1);
});

test('a channel that is not a text channel is refused', async (t) => {
  const c = await setup(t);
  c.fake.tokenResponse.webhook.channel_id = VOICE;
  const code = c.store.createLink(c.sid, 'group');
  assert.deepStrictEqual(await c.callback(c.groupParams(code)), {
    status: 400,
    text: 'OneTag can only connect a text channel. Open the link again and pick a text channel.',
  });
  assert.deepStrictEqual(c.store.peekLink(code, 'group'), { sessionId: c.sid });
});

test('the bot cannot post in the picked channel: connected, with the permission text', async (t) => {
  const c = await setup(t);
  c.fake.respond('POST /channels/:id/messages', () => ({ status: 403, body: { code: 50013, message: 'Missing Permissions' } }));
  const code = c.store.createLink(c.sid, 'group');
  assert.deepStrictEqual(await c.callback(c.groupParams(code)), {
    status: 200,
    text: "Connected, but OneTag can't post in #general. Give it permission to view the channel and send messages there.",
  });
  assert.strictEqual(c.store.bindingFor('discord', CHANNEL).sessionId, c.sid);
});

test('a first announcement that fails for another reason says so', async (t) => {
  const c = await setup(t);
  c.fake.respond('POST /channels/:id/messages', () => ({ status: 400, body: { code: 0, message: 'nope' } }));
  const code = c.store.createLink(c.sid, 'group');
  assert.deepStrictEqual(await c.callback(c.groupParams(code)), {
    status: 200,
    text: "Connected, but OneTag's first message in #general did not go through. Mention @OneTagAi there to check that it can post.",
  });
});

test('the access token and webhook token never appear in the log', async (t) => {
  const c = await setup(t);
  const code = c.store.createLink(c.sid, 'group');
  c.fake.respond('DELETE /webhooks/:id/:token', () => ({ status: 404, body: { message: `Unknown Webhook ${WEBHOOK_TOKEN}`, code: 10015 } }));
  await c.callback(c.groupParams(code));
  const code2 = c.store.createLink(c.sid, 'group');
  c.fake.respond('POST /oauth2/token', () => ({ status: 401, body: { error: 'invalid_client', access_token: ACCESS } }));
  await c.callback(c.groupParams(code2));
  const all = c.logs.join('\n');
  for (const secret of [ACCESS, REFRESH, WEBHOOK_TOKEN, SECRET, OAUTH_CODE, code, code2]) {
    assert.ok(!all.includes(secret), `log contains ${secret}:\n${all}`);
  }
});

// ---- the HTTP route ------------------------------------------------------------

async function serve(t, discordOAuth) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onetag-dco-srv-'));
  const store = createStore(path.join(dir, 'store.json'));
  const server = createServer({
    store,
    hub: createHub(),
    connectors: {},
    adminToken: 'a',
    log: () => {},
    ...(discordOAuth ? { discordOAuth } : {}),
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test('the route is 404 when oauth is not configured', async (t) => {
  const base = await serve(t, null);
  const res = await fetch(`${base}/discord/oauth?code=x&state=group.${'a'.repeat(32)}`);
  assert.strictEqual(res.status, 404);
});

test('the route answers plain text with no-store and no-referrer', async (t) => {
  const seen = [];
  const base = await serve(t, {
    handle: async (params, { ip }) => {
      seen.push({ params: Object.fromEntries(params), ip });
      return { status: 409, text: BOUND_ELSEWHERE };
    },
  });
  const res = await fetch(`${base}/discord/oauth?code=x&state=s&guild_id=1`);
  assert.strictEqual(res.status, 409);
  assert.strictEqual(res.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.strictEqual(res.headers.get('cache-control'), 'no-store');
  assert.strictEqual(res.headers.get('referrer-policy'), 'no-referrer');
  assert.strictEqual(res.headers.get('x-content-type-options'), 'nosniff');
  assert.strictEqual(await res.text(), BOUND_ELSEWHERE + '\n');
  assert.deepStrictEqual(seen, [{ params: { code: 'x', state: 's', guild_id: '1' }, ip: '127.0.0.1' }]);
  // Behind the proxy, the address the proxy appended (the relay's usual source).
  await fetch(`${base}/discord/oauth?code=y&state=s`, { headers: { 'x-forwarded-for': '1.2.3.4, 203.0.113.9' } });
  assert.strictEqual(seen[1].ip, '203.0.113.9');
  assert.strictEqual((await fetch(`${base}/discord/oauth`, { method: 'POST' })).status, 404);
  assert.strictEqual((await fetch(`${base}/discord/oauthx`)).status, 404);
});

test('the route answers 500 in plain text when the handler throws', async (t) => {
  const base = await serve(t, {
    handle: async () => {
      throw new Error('boom');
    },
  });
  const res = await fetch(`${base}/discord/oauth?code=x&state=s`);
  assert.strictEqual(res.status, 500);
  assert.strictEqual(res.headers.get('cache-control'), 'no-store');
  assert.strictEqual(await res.text(), 'Something went wrong. Open the link again.\n');
});
