'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createFakeDiscordRest, FakeWebSocket } = require('./fake-discord');
const { createDiscordRest } = require('../lib/relay/discord-rest');
const { createDiscord } = require('../lib/relay/discord');
const { createStore } = require('../lib/relay/store');
const { createHub } = require('../lib/relay/hub');
const { createLimiter } = require('../lib/relay/ratelimit');
const { createFakeTimers } = require('./fake-timers');

const APP_ID = '1579778312211927062';
const BOT_USER = { id: APP_ID, username: 'OneTagAi', bot: true };
const GUILD = '1300000000000000010';
const CHANNEL = '1300000000000000011';
const THREAD = '1300000000000000012';
const CHANNEL_B = '1300000000000000013';
const DM_CHANNEL = '1300000000000000020';
const ROLE_BOT = '1300000000000000040';
const ROLE_MODS = '1300000000000000041';
const BOB = { id: '1300000000000000031', username: 'bob', global_name: 'Bob Lee' };
const CAROL = { id: '1300000000000000032', username: 'carol', global_name: null };
const OWNER = { id: '1300000000000000033', username: 'owner', global_name: 'Owner' };

const ANNOUNCE =
  'Connected to Ann\'s session "billing bug". Just ask here: the session answers when a message is meant for it, and mentioning @OneTagAi always works. I read messages in this channel for context, starting with the last 50. For mentions only, send: @OneTagAi mentions only';
const GREET = `You're talking to Ann's session "billing bug". Just type your question.`;
const OFFLINE = "Ann's session is offline right now.";
const IDLE_TEXT = "Ann's session isn't answering right now. Your question is saved and will be answered when it's back.";
const THREADS = "I don't answer inside threads yet. Mention me in the channel itself.";
const NO_CODE = "OneTag connects an AI session to this chat. Ask the session's owner for a link.";
const NOT_CONNECTED =
  'I\'m not connected to a session here yet. In your AI session run "npx -y onetagai connect", then paste the connect line it prints into this channel.';
const DISCONNECTED = 'This chat was disconnected from its session.';
const INVALID = "This link isn't valid.";
const ALLOWED = { parse: [], replied_user: true };

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

// Everything a test needs, wired to the fake REST server and a FakeWebSocket
// gateway. Clocks advance instantly, so nothing waits in real time.
async function setup(t, { oauth = null, restWrap, limiterSleep, discord = {} } = {}) {
  FakeWebSocket.instances = [];
  const clock = { t: 1_000_000 };
  const now = () => clock.t;
  const sleep = async (ms) => {
    clock.t += ms;
  };
  const fake = await createFakeDiscordRest();
  fake.me = BOT_USER;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onetag-dc-'));
  const store = createStore(path.join(dir, 'store.json'), { now });
  const timers = createFakeTimers(clock);
  const hub = createHub({ now, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
  const limiter = createLimiter({ now, sleep: limiterSleep || sleep });
  const logs = [];
  const log = (...args) => logs.push(args.join(' '));
  const realRest = createDiscordRest({ token: 'TEST', apiBase: fake.url, sleep: async () => {}, log });
  const rest = restWrap ? restWrap(realRest) : realRest;
  const dc = createDiscord({
    token: 'TEST',
    applicationId: APP_ID,
    store,
    hub,
    limiter,
    rest,
    WebSocketImpl: FakeWebSocket,
    oauth,
    log,
    now,
    ...discord,
  });
  const started = dc.start();
  for (let i = 0; i < 50 && !FakeWebSocket.instances.length; i++) await flush();
  const ws = FakeWebSocket.instances[0];
  ws.serverOpen();
  ws.serverSend({ op: 10, d: { heartbeat_interval: 3_600_000 } });
  let seq = 1;
  ws.serverSend({
    op: 0,
    t: 'READY',
    s: seq++,
    d: { session_id: 's1', resume_gateway_url: 'wss://resume.example', user: BOT_USER, guilds: [] },
  });
  await started;
  ws.serverSend({
    op: 0,
    t: 'GUILD_CREATE',
    s: seq++,
    d: {
      id: GUILD,
      name: 'Team',
      owner_id: OWNER.id,
      roles: [
        { id: GUILD, name: '@everyone', permissions: '1024' },
        { id: ROLE_BOT, name: 'OneTagAi', managed: true, tags: { bot_id: APP_ID } },
        { id: ROLE_MODS, name: 'mods', permissions: '32' },
      ],
      channels: [
        { id: CHANNEL, type: 0, name: 'general' },
        { id: CHANNEL_B, type: 0, name: 'random' },
      ],
      threads: [{ id: THREAD, type: 11, name: 'side', parent_id: CHANNEL, guild_id: GUILD }],
    },
  });
  await flush();
  t.after(async () => {
    await dc.stop();
    await fake.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const session = store.createSession({ owner: 'Ann', title: 'billing bug' });
  let nextId = 1300000000000000500n;
  const ctx = { clock, timers, fake, store, hub, dc, logs, ws, sid: session.id };
  ctx.newId = () => String(nextId++);

  // A MESSAGE_CREATE payload.
  ctx.message = (content, { channel = CHANNEL, author = BOB, mentions = [], dm = false, ref, extra = {} } = {}) => ({
    id: ctx.newId(),
    channel_id: dm ? DM_CHANNEL : channel,
    ...(dm ? {} : { guild_id: GUILD, member: { nick: null } }),
    author,
    content,
    type: ref ? 19 : 0,
    mentions,
    mention_roles: [],
    mention_everyone: false,
    timestamp: '2026-12-08T10:00:00.000Z',
    ...(ref ? { referenced_message: ref, message_reference: { message_id: ref.id } } : {}),
    ...extra,
  });
  ctx.mention = (content, opts = {}) => ctx.message(content, { ...opts, mentions: [BOT_USER, ...(opts.mentions || [])] });
  ctx.handle = async (d, type = 'MESSAGE_CREATE') => {
    await dc.handleDispatch(type, d);
    await dc.idle();
  };
  ctx.bindGroup = async (channel = CHANNEL) => {
    const code = store.createLink(ctx.sid, 'group');
    await ctx.handle(ctx.mention(`<@${APP_ID}> connect ${code}`, { channel }));
    return code;
  };
  ctx.events = async (sid = ctx.sid, opts) => (await hub.poll(sid, 0, 0, opts)).events;
  // A poll from a CLI that takes overheard events, its agent waiting.
  ctx.listen = (sid = ctx.sid) => hub.poll(sid, 0, 0, { overheard: true });
  ctx.overheard = async (sid = ctx.sid) =>
    (await hub.poll(sid, 0, 0, { overheard: true })).events.filter((e) => e.type === 'overheard');
  ctx.messages = async (sid) => (await ctx.events(sid)).filter((e) => e.type === 'message');
  ctx.texts = () => fake.sent.map((s) => s.body.content);
  return ctx;
}

test('typed connect with a valid group code binds the channel, announces the exact text, and backfills the last 50 oldest first', async (t) => {
  const c = await setup(t);
  const code = c.store.createLink(c.sid, 'group');
  const cmd = c.mention(`<@${APP_ID}> connect ${code}`);
  // History, newest first as Discord returns it: the connect line itself, a
  // bot message, a webhook post and two real messages.
  c.fake.history[CHANNEL] = [
    { ...cmd },
    { id: '1300000000000000403', channel_id: CHANNEL, author: BOT_USER, content: ANNOUNCE, type: 0, timestamp: '2026-12-08T09:59:00.000Z', mentions: [] },
    { id: '1300000000000000402', channel_id: CHANNEL, author: CAROL, content: 'second', type: 0, timestamp: '2026-12-08T09:58:00.000Z', mentions: [] },
    { id: '1300000000000000401', channel_id: CHANNEL, author: CAROL, webhook_id: '9', content: 'hook', type: 0, timestamp: '2026-12-08T09:57:30.000Z', mentions: [] },
    { id: '1300000000000000400', channel_id: CHANNEL, author: BOB, content: 'first', type: 0, timestamp: '2026-12-08T09:57:00.000Z', mentions: [] },
  ];
  await c.handle(cmd);
  assert.deepStrictEqual(c.texts(), [ANNOUNCE]);
  assert.strictEqual(c.fake.sent[0].channelId, CHANNEL);
  assert.strictEqual(c.fake.sent[0].body.message_reference, undefined);
  assert.deepStrictEqual(c.fake.sent[0].body.allowed_mentions, ALLOWED);
  assert.strictEqual(c.store.bindingFor('discord', CHANNEL).sessionId, c.sid);
  const history = c.fake.callsTo('GET /channels/:id/messages');
  assert.strictEqual(history.length, 1);
  assert.strictEqual(history[0].query.limit, '50');
  assert.strictEqual(history[0].query.before, cmd.id);
  const events = await c.events();
  assert.strictEqual(events[0].type, 'bound');
  assert.deepStrictEqual(events[0].chat, { platform: 'discord', id: CHANNEL, kind: 'group', title: 'Team #general' });
  const msgs = events.slice(1);
  assert.deepStrictEqual(
    msgs.map((e) => [e.type, e.text, e.messageId, e.mentioned, e.missed, e.from.name]),
    [
      ['message', 'first', '1300000000000000400', false, false, 'Bob Lee'],
      ['message', 'second', '1300000000000000402', false, false, 'carol'],
    ],
  );
  assert.strictEqual(msgs[0].ts, Date.parse('2026-12-08T09:57:00.000Z'));
});

test('a failed backfill is logged and the binding stands', async (t) => {
  const c = await setup(t);
  c.fake.respond('GET /channels/:id/messages', () => ({ status: 403, body: { code: 50013, message: 'Missing Permissions' } }));
  await c.bindGroup();
  assert.deepStrictEqual(c.texts(), [ANNOUNCE]);
  assert.strictEqual(c.store.bindingFor('discord', CHANNEL).sessionId, c.sid);
  assert.ok(c.logs.some((l) => l.includes('backfill')));
  assert.deepStrictEqual((await c.events()).map((e) => e.type), ['bound']);
});

test('typed connect with a used code replies "This link has already been used." and keeps the first binding', async (t) => {
  const c = await setup(t);
  const code = await c.bindGroup();
  const other = c.store.createSession({ owner: 'Eve', title: 'x' });
  const again = c.mention(`<@${APP_ID}> connect ${code}`, { channel: CHANNEL_B });
  await c.handle(again);
  assert.deepStrictEqual(c.texts(), [ANNOUNCE, 'This link has already been used.']);
  assert.strictEqual(c.fake.sent[1].channelId, CHANNEL_B);
  assert.deepStrictEqual(c.fake.sent[1].body.message_reference, { message_id: again.id, fail_if_not_exists: false });
  assert.strictEqual(c.store.bindingFor('discord', CHANNEL_B), null);
  assert.strictEqual(c.store.bindingFor('discord', CHANNEL).sessionId, c.sid);
  assert.notStrictEqual(c.store.bindingFor('discord', CHANNEL).sessionId, other.id);
  // Expired, unknown and dm codes typed in a channel.
  const expired = c.store.createLink(c.sid, 'group');
  c.clock.t += 15 * 60 * 1000;
  await c.handle(c.mention(`<@${APP_ID}> connect ${expired}`, { channel: CHANNEL_B }));
  await c.handle(c.mention(`<@${APP_ID}> connect ${'0'.repeat(32)}`, { channel: CHANNEL_B }));
  await c.handle(c.mention(`<@${APP_ID}> connect ${c.store.createLink(c.sid, 'dm')}`, { channel: CHANNEL_B }));
  assert.deepStrictEqual(c.texts().slice(2), [
    'This link has expired. Ask the owner for a new one.',
    "This link isn't valid.",
    "This link isn't valid.",
  ]);
});

test('typed connect in a channel bound to another session gets the bound-elsewhere text', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  const other = c.store.createSession({ owner: 'Eve', title: 'x' });
  const code = c.store.createLink(other.id, 'group');
  await c.handle(c.mention(`<@${APP_ID}> CONNECT ${code.toUpperCase()}`));
  assert.deepStrictEqual(c.texts(), [ANNOUNCE, 'This chat is already connected to another session. Disconnect it first.']);
  assert.strictEqual(c.store.bindingFor('discord', CHANNEL).sessionId, c.sid);
  // The connect lines were never published as messages.
  assert.deepStrictEqual(await c.messages(), []);
});

test('dm "connect <code>" binds the dm and greets', async (t) => {
  const c = await setup(t);
  const code = c.store.createLink(c.sid, 'dm');
  await c.handle(c.message(`connect ${code}`, { dm: true }));
  assert.deepStrictEqual(c.texts(), [GREET]);
  assert.strictEqual(c.fake.sent[0].channelId, DM_CHANNEL);
  assert.strictEqual(c.store.bindingFor('discord', DM_CHANNEL).kind, 'dm');
  const events = await c.events();
  assert.deepStrictEqual(events.map((e) => e.type), ['guest_joined']);
  assert.deepStrictEqual(events[0].chat, { platform: 'discord', id: DM_CHANNEL, kind: 'dm', title: 'Bob Lee' });
  assert.deepStrictEqual(events[0].from, { id: BOB.id, name: 'Bob Lee' });
  // A dm bound to another session switches over.
  const other = c.store.createSession({ owner: 'Eve', title: 'refunds' });
  await c.handle(c.message(`connect ${c.store.createLink(other.id, 'dm')}`, { dm: true }));
  assert.strictEqual(c.store.bindingFor('discord', DM_CHANNEL).sessionId, other.id);
  // The old session's queued events for this chat are dropped; it is told it lost the chat.
  assert.deepStrictEqual((await c.events()).map((e) => e.type), ['unbound']);
  assert.deepStrictEqual((await c.events(other.id)).map((e) => e.type), ['guest_joined']);
});

test('plain channel message is published with mentioned false and no reaction', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  await c.hub.poll(c.sid, 0, 0);
  const m = c.message('hello all', { extra: { member: { nick: 'Bobby' } } });
  await c.handle(m);
  const [e] = await c.messages();
  assert.deepStrictEqual(e, {
    type: 'message',
    chat: { platform: 'discord', id: CHANNEL, kind: 'group', title: 'Team #general' },
    from: { id: BOB.id, name: 'Bobby' },
    text: 'hello all',
    messageId: m.id,
    replyTo: null,
    mentioned: false,
    missed: false,
    ts: Date.parse(m.timestamp),
    seq: e.seq,
  });
  assert.deepStrictEqual(c.fake.reactions, []);
  assert.deepStrictEqual(c.texts(), [ANNOUNCE]);
});

test('mention by user id is published with mentioned true, the bot mention stripped, other user mentions rendered as @name', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  await c.hub.poll(c.sid, 0, 0);
  const carol = { ...CAROL, member: { nick: 'Caz' } };
  await c.handle(c.mention(`<@!${APP_ID}> ask <@${CAROL.id}> about <@999> please`, { mentions: [carol] }));
  await c.handle(c.mention(`what about this <@${APP_ID}>`));
  const msgs = await c.messages();
  assert.deepStrictEqual(msgs.map((e) => [e.text, e.mentioned]), [
    ['ask @Caz about <@999> please', true],
    ['what about this', true],
  ]);
});

test('@everyone or a role mention alone is not a mention', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  await c.handle(c.message('@everyone look', { extra: { mention_everyone: true } }));
  await c.handle(c.message('<@&1300000000000000099> look', { extra: { mention_roles: ['1300000000000000099'] } }));
  const msgs = await c.messages();
  assert.deepStrictEqual(msgs.map((e) => e.mentioned), [false, false]);
  assert.deepStrictEqual(c.texts(), [ANNOUNCE]); // no offline text
});

test("reply to the bot's message counts as a mention and fills replyTo", async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  await c.hub.poll(c.sid, 0, 0);
  const botMsg = { id: '1300000000000000450', channel_id: CHANNEL, author: BOT_USER, content: 'x'.repeat(2500), type: 0, mentions: [] };
  await c.handle(c.message('and then?', { ref: botMsg }));
  const [e] = await c.messages();
  assert.strictEqual(e.mentioned, true);
  assert.deepStrictEqual(e.replyTo, { messageId: '1300000000000000450', fromName: 'OneTagAi', text: 'x'.repeat(2000) });
  // A reply to someone else is not a mention.
  const bobMsg = c.message('q');
  await c.handle(c.message('me too', { ref: bobMsg, author: CAROL }));
  const msgs = await c.messages();
  assert.strictEqual(msgs[1].mentioned, false);
  assert.strictEqual(msgs[1].replyTo.fromName, 'Bob Lee');
});

test('mention while online gets an eyes reaction on that message id (URL-encoded emoji) and no text', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  await c.hub.poll(c.sid, 0, 0);
  const m = c.mention(`<@${APP_ID}> hi`);
  await c.handle(m);
  assert.deepStrictEqual(c.fake.reactions, [{ channelId: CHANNEL, messageId: m.id, emoji: '👀' }]);
  const call = c.fake.callsTo('PUT /channels/:id/messages/:id/reactions/:id/@me')[0];
  assert.strictEqual(call.path, `/channels/${CHANNEL}/messages/${m.id}/reactions/%F0%9F%91%80/@me`);
  assert.deepStrictEqual(c.texts(), [ANNOUNCE]);
  const [e] = await c.messages();
  assert.strictEqual(e.missed, false);
});

test('a failed reaction is logged and the event is still published', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  await c.hub.poll(c.sid, 0, 0);
  c.fake.respond('PUT /channels/:id/messages/:id/reactions/:id/@me', () => ({ status: 403, body: { code: 50013, message: 'no' } }));
  await c.handle(c.mention(`<@${APP_ID}> hi`));
  assert.strictEqual((await c.messages()).length, 1);
  assert.ok(c.logs.some((l) => l.includes('reaction')));
});

test('mention while offline gets the offline text as a reply and missed true', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  const m = c.mention(`<@${APP_ID}> anyone?`);
  await c.handle(m);
  assert.deepStrictEqual(c.texts(), [ANNOUNCE, OFFLINE]);
  assert.deepStrictEqual(c.fake.sent[1].body.message_reference, { message_id: m.id, fail_if_not_exists: false });
  assert.deepStrictEqual(c.fake.sent[1].body.allowed_mentions, ALLOWED);
  assert.deepStrictEqual(c.fake.reactions, []);
  const [e] = await c.messages();
  assert.strictEqual(e.missed, true);
  assert.strictEqual(e.mentioned, true);
});

test('dm messages count as mentions', async (t) => {
  const c = await setup(t);
  await c.handle(c.message(`connect ${c.store.createLink(c.sid, 'dm')}`, { dm: true }));
  await c.handle(c.message('how do refunds work?', { dm: true }));
  const [e] = await c.messages();
  assert.strictEqual(e.mentioned, true);
  assert.strictEqual(e.text, 'how do refunds work?');
  assert.deepStrictEqual(c.texts(), [GREET, OFFLINE]);
});

test('idle over 600s gets the idle text once per channel per 10 minutes', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  await c.bindGroup(CHANNEL_B);
  await c.hub.poll(c.sid, 0, 0, { idleSec: 601 });
  const first = c.mention(`<@${APP_ID}> anyone?`);
  await c.handle(first);
  assert.deepStrictEqual(c.texts(), [ANNOUNCE, ANNOUNCE, IDLE_TEXT]);
  assert.deepStrictEqual(c.fake.sent[2].body.message_reference, { message_id: first.id, fail_if_not_exists: false });
  c.clock.t += 9 * 60 * 1000;
  await c.hub.poll(c.sid, 0, 0, { idleSec: 1141 });
  const second = c.mention(`<@${APP_ID}> hello?`);
  await c.handle(second);
  await c.handle(c.mention(`<@${APP_ID}> and here?`, { channel: CHANNEL_B }));
  assert.deepStrictEqual(c.texts(), [ANNOUNCE, ANNOUNCE, IDLE_TEXT, IDLE_TEXT]);
  assert.deepStrictEqual(c.fake.reactions.map((r) => r.messageId), [second.id]);
  c.clock.t += 60 * 1000;
  await c.hub.poll(c.sid, 0, 0, { idleSec: 1201 });
  await c.handle(c.mention(`<@${APP_ID}> still nobody?`));
  assert.deepStrictEqual(c.texts(), [ANNOUNCE, ANNOUNCE, IDLE_TEXT, IDLE_TEXT, IDLE_TEXT]);
});

test('messages from bots, webhooks, system types and empty content are ignored', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  await c.handle(c.mention(`<@${APP_ID}> hi`, { author: { ...CAROL, bot: true } }));
  await c.handle(c.mention(`<@${APP_ID}> hi`, { extra: { webhook_id: '1300000000000000077' } }));
  await c.handle(c.mention(`<@${APP_ID}> joined`, { extra: { type: 7 } }));
  await c.handle(c.mention('   '));
  await c.handle(c.message(''));
  assert.deepStrictEqual(await c.messages(), []);
  assert.deepStrictEqual(c.texts(), [ANNOUNCE]);
});

test('mention inside a thread gets the threads text and nothing is published', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  const m = c.mention(`<@${APP_ID}> hi`, { channel: THREAD });
  await c.handle(m);
  await c.handle(c.message('just chatting', { channel: THREAD }));
  assert.deepStrictEqual(c.texts(), [ANNOUNCE, THREADS]);
  assert.strictEqual(c.fake.sent[1].channelId, THREAD);
  assert.deepStrictEqual(c.fake.sent[1].body.message_reference, { message_id: m.id, fail_if_not_exists: false });
  assert.deepStrictEqual(await c.messages(), []);
});

test('an unknown channel is looked up once and cached', async (t) => {
  const c = await setup(t);
  const other = '1300000000000000088';
  c.fake.channels[other] = { id: other, type: 11, guild_id: GUILD, parent_id: CHANNEL, name: 'new thread' };
  await c.handle(c.mention(`<@${APP_ID}> hi`, { channel: other }));
  await c.handle(c.mention(`<@${APP_ID}> again`, { channel: other }));
  assert.strictEqual(c.fake.callsTo('GET /channels/:id').length, 1);
  assert.deepStrictEqual(c.texts(), [THREADS]); // the second is within 60 s
  // A voice or forum channel is ignored.
  const voice = '1300000000000000089';
  c.fake.channels[voice] = { id: voice, type: 2, guild_id: GUILD, name: 'voice' };
  await c.handle(c.mention(`<@${APP_ID}> hi`, { channel: voice }));
  assert.deepStrictEqual(c.texts(), [THREADS]);
});

test('unbound channel mention gets the not-connected text; after unbind the disconnected text', async (t) => {
  const c = await setup(t);
  await c.handle(c.message('no mention here'));
  await c.handle(c.mention(`<@${APP_ID}> hi`));
  assert.deepStrictEqual(c.texts(), [NOT_CONNECTED]);
  await c.bindGroup();
  c.store.unbind('discord', CHANNEL);
  c.clock.t += 61 * 1000; // past the not-connected text's window
  await c.handle(c.mention(`<@${APP_ID}> hi`));
  assert.deepStrictEqual(c.texts(), [NOT_CONNECTED, ANNOUNCE, DISCONNECTED]);
});

test('unbound dm gets the no-code text', async (t) => {
  const c = await setup(t);
  await c.handle(c.message('hello?', { dm: true }));
  await c.handle(c.message(`connect ${'f'.repeat(32)}`, { dm: true }));
  assert.deepStrictEqual(c.texts(), [NO_CODE, "This link isn't valid."]);
  assert.deepStrictEqual(c.fake.sent[0].body.allowed_mentions, ALLOWED);
});

test('send splits 4500 chars into 3 messages of at most 2000, only the first has message_reference with fail_if_not_exists false', async (t) => {
  const c = await setup(t);
  const replyTo = '1300000000000000600';
  const text = ['a'.repeat(1500), 'b'.repeat(1500), 'c'.repeat(1498)].join('\n');
  const res = await c.dc.send({ chatId: CHANNEL, replyTo, text });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.partial, undefined);
  assert.strictEqual(c.fake.sent.length, 3);
  assert.ok(c.fake.sent.every((s) => s.body.content.length <= 2000));
  assert.deepStrictEqual(c.fake.sent[0].body.message_reference, { message_id: replyTo, fail_if_not_exists: false });
  assert.strictEqual(c.fake.sent[1].body.message_reference, undefined);
  assert.strictEqual(c.fake.sent[2].body.message_reference, undefined);
  assert.strictEqual(res.messageIds.length, 3);
  assert.ok(res.messageIds.every((id) => typeof id === 'string' && /^\d+$/.test(id)));
  // No replyTo: no message_reference at all.
  await c.dc.send({ chatId: CHANNEL, replyTo: null, text: 'hi' });
  assert.strictEqual(c.fake.sent[3].body.message_reference, undefined);
});

test('every send carries allowed_mentions parse [] and replied_user true even when the text contains @everyone and <@&123>', async (t) => {
  const c = await setup(t);
  await c.dc.send({ chatId: CHANNEL, replyTo: '1300000000000000600', text: '@everyone @here <@&123> <@1300000000000000031>' });
  await c.dc.send({ chatId: CHANNEL, text: 'x'.repeat(3000) });
  assert.strictEqual(c.fake.sent.length, 3);
  for (const s of c.fake.sent) assert.deepStrictEqual(s.body.allowed_mentions, ALLOWED);
  assert.strictEqual(c.fake.sent[0].body.content, '@everyone @here <@&123> <@1300000000000000031>');
});

test('send keeps replyTo as the exact string, even 1300000000000000001', async (t) => {
  const c = await setup(t);
  await c.dc.send({ chatId: CHANNEL, replyTo: '1300000000000000001', text: 'ok' });
  assert.strictEqual(c.fake.sent[0].body.message_reference.message_id, '1300000000000000001');
  const raw = c.fake.callsTo('POST /channels/:id/messages')[0];
  assert.strictEqual(raw.body.message_reference.message_id, '1300000000000000001');
  // An invalid replyTo is dropped rather than sent.
  await c.dc.send({ chatId: CHANNEL, replyTo: 'abc', text: 'ok' });
  assert.strictEqual(c.fake.sent[1].body.message_reference, undefined);
});

test('a 429 on the second chunk retries and the reply completes', async (t) => {
  const c = await setup(t);
  let posts = 0;
  c.fake.respond('POST /channels/:id/messages', (call) => {
    posts++;
    if (posts === 2) return { status: 429, headers: { 'retry-after': '1' }, body: { message: 'slow', retry_after: 0.5, global: false } };
    c.fake.sent.push({ channelId: call.path.split('/')[2], body: call.body });
    return { status: 200, body: { id: String(1300000000000000700n + BigInt(posts)), channel_id: CHANNEL } };
  });
  const res = await c.dc.send({ chatId: CHANNEL, replyTo: '1300000000000000600', text: 'a'.repeat(2000) + 'b'.repeat(1000) });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.partial, undefined);
  assert.strictEqual(res.messageIds.length, 2);
  assert.strictEqual(posts, 3);
  assert.deepStrictEqual(c.fake.sent.map((s) => s.body.content.length), [2000, 1000]);
});

test('a failure after the first chunk returns partial with the posted id', async (t) => {
  const c = await setup(t);
  let posts = 0;
  c.fake.respond('POST /channels/:id/messages', (call) => {
    posts++;
    if (posts >= 2) return { status: 403, body: { code: 50013, message: 'Missing Permissions' } };
    return { status: 200, body: { id: '1300000000000000801', channel_id: call.path.split('/')[2] } };
  });
  const partial = await c.dc.send({ chatId: CHANNEL, replyTo: '1300000000000000600', text: 'a'.repeat(5000) });
  assert.deepStrictEqual(partial, { ok: true, partial: true, messageIds: ['1300000000000000801'] });
  const none = await c.dc.send({ chatId: CHANNEL, replyTo: '1300000000000000600', text: 'b' });
  assert.deepStrictEqual(none, { ok: false, messageIds: [] });
  assert.ok(c.logs.includes(`discord send to ${CHANNEL} refused: 50013`));
});

test("GUILD_DELETE without unavailable unbinds that guild's bound channels and publishes unbound", async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  await c.bindGroup(CHANNEL_B);
  await c.handle(c.message('hi'));
  await c.handle({ id: GUILD }, 'GUILD_DELETE');
  assert.strictEqual(c.store.bindingFor('discord', CHANNEL), null);
  assert.strictEqual(c.store.bindingFor('discord', CHANNEL_B), null);
  const events = await c.events();
  // Queued events for those channels are dropped (hub.drop), then each is reported unbound.
  assert.deepStrictEqual(events.map((e) => e.type), ['unbound', 'unbound']);
  assert.deepStrictEqual(events.map((e) => e.chat.id).sort(), [CHANNEL, CHANNEL_B]);
});

test('GUILD_DELETE with unavailable true changes nothing', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  await c.handle({ id: GUILD, unavailable: true }, 'GUILD_DELETE');
  assert.strictEqual(c.store.bindingFor('discord', CHANNEL).sessionId, c.sid);
  assert.deepStrictEqual((await c.events()).map((e) => e.type), ['bound']);
});

test('CHANNEL_DELETE of a bound channel unbinds it', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  await c.bindGroup(CHANNEL_B);
  await c.handle({ id: CHANNEL, type: 0, guild_id: GUILD, name: 'general' }, 'CHANNEL_DELETE');
  assert.strictEqual(c.store.bindingFor('discord', CHANNEL), null);
  assert.strictEqual(c.store.bindingFor('discord', CHANNEL_B).sessionId, c.sid);
  const events = await c.events();
  assert.deepStrictEqual(events.map((e) => [e.type, e.chat.id]), [
    ['bound', CHANNEL_B],
    ['unbound', CHANNEL],
  ]);
  assert.deepStrictEqual(events[1].chat, { platform: 'discord', id: CHANNEL, kind: 'group', title: 'Team #general' });
});

test('blocked session gets no reply at all', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  c.store.setBlocked(c.sid, true);
  await c.handle(c.mention(`<@${APP_ID}> hi`));
  await c.handle(c.message('plain'));
  assert.deepStrictEqual(c.texts(), [ANNOUNCE]);
  assert.deepStrictEqual(c.fake.reactions, []);
  assert.deepStrictEqual(await c.messages(), []);
});

test('linkFor with oauth builds the bot+webhook.incoming URL with state group.<code>', async (t) => {
  const c = await setup(t, { oauth: { redirectUri: 'https://bot.onetagai.com/discord/oauth' } });
  const code = 'a'.repeat(32);
  const redirect = encodeURIComponent('https://bot.onetagai.com/discord/oauth');
  assert.strictEqual(
    c.dc.linkFor(code, 'group'),
    `https://discord.com/oauth2/authorize?client_id=${APP_ID}&scope=bot+webhook.incoming&permissions=274877975616&response_type=code&redirect_uri=${redirect}&state=group.${code}`,
  );
  // No one-click direct-message link: the typed line stays the way in, and
  // the code-in-channel line stays the fallback for a server the bot is in.
  assert.strictEqual(c.dc.linkFor(code, 'dm'), `https://discord.com/users/${APP_ID}`);
  assert.ok(!c.dc.linkFor(code, 'dm').includes('integration_type'));
  assert.strictEqual(c.dc.sayFor(code, 'group'), `@OneTagAi connect ${code}`);
  assert.strictEqual(c.dc.sayFor(code, 'dm'), `connect ${code}`);
});

test('linkFor without oauth builds the plain install URL and sayFor gives "@OneTagAi connect <code>"', async (t) => {
  const c = await setup(t);
  const code = 'b'.repeat(32);
  assert.strictEqual(
    c.dc.linkFor(code, 'group'),
    `https://discord.com/oauth2/authorize?client_id=${APP_ID}&scope=bot&permissions=274877975616`,
  );
  assert.strictEqual(c.dc.linkFor(code, 'dm'), `https://discord.com/users/${APP_ID}`);
  assert.strictEqual(c.dc.sayFor(code, 'group'), `@OneTagAi connect ${code}`);
  assert.strictEqual(c.dc.sayFor(code, 'dm'), `connect ${code}`);
  assert.strictEqual(c.dc.state(), 'ready');
});

test('gateway dispatches reach the connector', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  await c.hub.poll(c.sid, 0, 0);
  c.ws.serverSend({ op: 0, t: 'MESSAGE_CREATE', s: 10, d: c.message('via the socket') });
  for (let i = 0; i < 20 && !(await c.messages()).length; i++) await flush();
  assert.deepStrictEqual((await c.messages()).map((e) => e.text), ['via the socket']);
});

test('a reading loop is not blocked by a slow send', async (t) => {
  const hung = new Set();
  const c = await setup(t, {
    restWrap: (real) => ({
      request: (method, p, opts) =>
        method === 'POST' && hung.has(p.split('/')[2]) ? new Promise(() => {}) : real.request(method, p, opts),
    }),
  });
  await c.bindGroup();
  await c.bindGroup(CHANNEL_B);
  hung.add(CHANNEL);
  const timeout = (ms) =>
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('handleDispatch was blocked')), ms);
      timer.unref();
    });
  // Offline mention in A: its offline text never gets an answer.
  await Promise.race([c.dc.handleDispatch('MESSAGE_CREATE', c.mention(`<@${APP_ID}> stuck?`)), timeout(1000)]);
  await Promise.race([c.dc.handleDispatch('MESSAGE_CREATE', c.message('meanwhile in B', { channel: CHANNEL_B })), timeout(1000)]);
  const msgs = await c.messages();
  assert.deepStrictEqual(msgs.map((e) => [e.chat.id, e.text]), [
    [CHANNEL, 'stuck?'],
    [CHANNEL_B, 'meanwhile in B'],
  ]);
  assert.deepStrictEqual(c.texts(), [ANNOUNCE, ANNOUNCE]);
});

test('bindChannel binds, announces and reports names; a used code is refused', async (t) => {
  const c = await setup(t, { oauth: { redirectUri: 'https://bot.onetagai.com/discord/oauth' } });
  const code = c.store.createLink(c.sid, 'group');
  const { announced, ...res } = await c.dc.bindChannel({ code, guildId: GUILD, channelId: CHANNEL });
  assert.deepStrictEqual(res, { ok: true, channelName: 'general', guildName: 'Team' });
  assert.deepStrictEqual(await announced, { ok: true });
  await c.dc.idle();
  assert.deepStrictEqual(c.texts(), [ANNOUNCE]);
  assert.strictEqual(c.store.bindingFor('discord', CHANNEL).sessionId, c.sid);
  assert.deepStrictEqual((await c.events()).map((e) => e.type), ['bound']);
  assert.deepStrictEqual(await c.dc.bindChannel({ code, guildId: GUILD, channelId: CHANNEL_B }), { error: 'used' });
  const other = c.store.createSession({ owner: 'Eve', title: 'x' });
  const code2 = c.store.createLink(other.id, 'group');
  assert.deepStrictEqual(await c.dc.bindChannel({ code: code2, guildId: GUILD, channelId: CHANNEL }), {
    error: 'bound_elsewhere',
  });
});

test('bindChannel reports when the bot cannot post in the channel', async (t) => {
  const c = await setup(t);
  c.fake.respond('POST /channels/:id/messages', () => ({ status: 403, body: { code: 50001, message: 'Missing Access' } }));
  const code = c.store.createLink(c.sid, 'group');
  const { announced, ...res } = await c.dc.bindChannel({ code, guildId: GUILD, channelId: CHANNEL });
  assert.deepStrictEqual(res, { ok: true, channelName: 'general', guildName: 'Team' });
  assert.deepStrictEqual(await announced, { ok: false, canPost: false });
  assert.strictEqual(c.store.bindingFor('discord', CHANNEL).sessionId, c.sid);
});

test('bindChannel tells a channel the bot cannot see, a non-text channel and a failed announcement apart', async (t) => {
  const c = await setup(t);
  const code = c.store.createLink(c.sid, 'group');
  const hidden = '1300000000000000077';
  c.fake.respond('GET /channels/:id', () => ({ status: 403, body: { code: 50001, message: 'Missing Access' } }));
  assert.deepStrictEqual(await c.dc.bindChannel({ code, guildId: GUILD, channelId: hidden }), { error: 'no_access' });
  c.fake.respond('GET /channels/:id', () => ({ status: 200, body: { id: hidden, type: 2, name: 'Lounge', guild_id: GUILD } }));
  assert.deepStrictEqual(await c.dc.bindChannel({ code, guildId: GUILD, channelId: hidden }), { error: 'not_text' });
  assert.deepStrictEqual(c.store.peekLink(code, 'group'), { sessionId: c.sid });
  c.fake.respond('GET /channels/:id', () => ({ status: 200, body: { id: '1300000000000000078', type: 0, name: 'x', guild_id: '1300000000000000099' } }));
  assert.deepStrictEqual(await c.dc.bindChannel({ code, guildId: GUILD, channelId: '1300000000000000078' }), {
    error: 'wrong_server',
  });
  c.fake.respond('POST /channels/:id/messages', () => ({ status: 400, body: { code: 0, message: 'nope' } }));
  const { announced, ...res } = await c.dc.bindChannel({ code, guildId: GUILD, channelId: CHANNEL });
  assert.deepStrictEqual(res, { ok: true, channelName: 'general', guildName: 'Team' });
  assert.deepStrictEqual(await announced, { ok: false });
});

test('bindChannel looks the channel up with one quick call and does not wait for the announcement', async (t) => {
  const opts = [];
  let hang = false;
  const c = await setup(t, {
    restWrap: (real) => ({
      request: (method, p, o) => {
        opts.push([method, p, o]);
        if (hang && method === 'POST') return new Promise(() => {});
        return real.request(method, p, o);
      },
    }),
  });
  const fresh = '1300000000000000079';
  c.fake.channels[fresh] = { id: fresh, type: 0, name: 'fresh', guild_id: GUILD };
  hang = true;
  const code = c.store.createLink(c.sid, 'group');
  const res = await c.dc.bindChannel({ code, guildId: GUILD, channelId: fresh });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(c.store.bindingFor('discord', fresh).sessionId, c.sid);
  const lookup = opts.find(([m, p]) => m === 'GET' && p === `/channels/${fresh}`);
  assert.strictEqual(lookup[2].quick, true);
});

test('bindDm opens the dm, binds it and greets', async (t) => {
  const c = await setup(t);
  c.fake.dms[BOB.id] = { id: DM_CHANNEL, type: 1, recipients: [BOB] };
  const code = c.store.createLink(c.sid, 'dm');
  const res = await c.dc.bindDm({ code, userId: BOB.id });
  assert.deepStrictEqual(res, { ok: true, dmChannelId: DM_CHANNEL });
  assert.deepStrictEqual(c.texts(), [GREET]);
  assert.strictEqual(c.fake.sent[0].body.message_reference, undefined);
  assert.strictEqual(c.store.bindingFor('discord', DM_CHANNEL).kind, 'dm');
  const [e] = await c.events();
  assert.deepStrictEqual([e.type, e.from], ['guest_joined', { id: BOB.id, name: 'Bob Lee' }]);
  assert.deepStrictEqual(await c.dc.bindDm({ code: 'c'.repeat(32), userId: BOB.id }), { error: 'invalid' });
  c.fake.respond('POST /channels/:id/messages', () => ({ status: 403, body: { code: 50007, message: 'Cannot send messages to this user' } }));
  assert.deepStrictEqual(await c.dc.bindDm({ code, userId: BOB.id }), { error: 'cannot_dm' });
});

// ---- fix round 1 -------------------------------------------------------------

test('the install link asks for exactly view, send, read history, reactions and send in threads', async (t) => {
  const c = await setup(t);
  const perms = BigInt(new URL(c.dc.linkFor('a'.repeat(32), 'group')).searchParams.get('permissions'));
  const bits = [6n, 10n, 11n, 16n, 38n]; // ADD_REACTIONS, VIEW_CHANNEL, SEND_MESSAGES, READ_MESSAGE_HISTORY, SEND_MESSAGES_IN_THREADS
  assert.strictEqual(perms, bits.reduce((a, b) => a | (1n << b), 0n));
  assert.strictEqual(perms, 274877975616n);
  assert.strictEqual(perms & (1n << 17n), 0n); // never MENTION_EVERYONE
});

test("the bot's own role counts as a mention for the connect line and questions; other roles do not", async (t) => {
  const c = await setup(t);
  const code = c.store.createLink(c.sid, 'group');
  const roleMention = (content) => c.message(content, { extra: { mention_roles: [ROLE_BOT] } });
  await c.handle(roleMention(`<@&${ROLE_BOT}> connect ${code}`));
  assert.deepStrictEqual(c.texts(), [ANNOUNCE]);
  assert.strictEqual(c.store.bindingFor('discord', CHANNEL).sessionId, c.sid);
  await c.hub.poll(c.sid, 0, 0);
  const q = roleMention(`<@&${ROLE_BOT}> hi there`);
  await c.handle(q);
  await c.handle(c.message(`<@&${ROLE_MODS}> hi`, { extra: { mention_roles: [ROLE_MODS] } }));
  await c.handle(roleMention(`ask <@&${ROLE_BOT}> later`));
  assert.deepStrictEqual((await c.messages()).map((e) => [e.text, e.mentioned]), [
    ['hi there', true],
    [`<@&${ROLE_MODS}> hi`, false],
    ['ask @OneTagAi later', true],
  ]);
  assert.strictEqual(c.fake.reactions[0].messageId, q.id);
  // A role deleted no longer counts; a new bot role does.
  await c.handle({ guild_id: GUILD, role_id: ROLE_BOT }, 'GUILD_ROLE_DELETE');
  await c.handle(roleMention(`<@&${ROLE_BOT}> again`));
  const newRole = '1300000000000000042';
  await c.handle({ guild_id: GUILD, role: { id: newRole, name: 'OneTagAi', tags: { bot_id: APP_ID } } }, 'GUILD_ROLE_CREATE');
  await c.handle(c.message(`<@&${newRole}> back`, { extra: { mention_roles: [newRole] } }));
  const msgs = await c.messages();
  assert.deepStrictEqual(msgs.slice(3).map((e) => [e.text, e.mentioned]), [
    [`<@&${ROLE_BOT}> again`, false],
    ['back', true],
  ]);
});

test('a mention sent right after the connect line is a live question, not backfilled context', async (t) => {
  const c = await setup(t);
  const code = c.store.createLink(c.sid, 'group');
  const old = c.message('earlier talk');
  const cmd = c.mention(`<@${APP_ID}> connect ${code}`);
  const q = c.mention(`<@${APP_ID}> what is broken?`);
  // The fake ignores `before`, so the history holds the question too, as a
  // history fetched a moment after it was sent would.
  c.fake.history[CHANNEL] = [q, cmd, old];
  await Promise.all([c.dc.handleDispatch('MESSAGE_CREATE', cmd), c.dc.handleDispatch('MESSAGE_CREATE', q)]);
  await c.dc.idle();
  assert.strictEqual(c.fake.callsTo('GET /channels/:id/messages')[0].query.before, cmd.id);
  const events = await c.events();
  assert.deepStrictEqual(events.map((e) => [e.type, e.text, e.mentioned, e.missed]), [
    ['bound', undefined, undefined, undefined],
    ['message', 'earlier talk', false, false],
    ['message', 'what is broken?', true, true],
  ]);
  assert.deepStrictEqual(c.texts(), [ANNOUNCE, OFFLINE]);
  assert.strictEqual(c.fake.sent[1].body.message_reference.message_id, q.id);
});

test('live messages that raced a channel backfill are not published twice, but a question still is', async (t) => {
  let release;
  const gate = new Promise((r) => (release = r));
  const c = await setup(t, {
    restWrap: (real) => ({
      request: async (method, p, opts) => {
        if (method === 'GET' && p.endsWith('/messages')) await gate;
        return real.request(method, p, opts);
      },
    }),
  });
  const plain = c.message('plain one');
  const question = c.mention(`<@${APP_ID}> a question`);
  c.fake.history[CHANNEL] = [question, plain];
  const code = c.store.createLink(c.sid, 'group');
  const bound = c.dc.bindChannel({ code, guildId: GUILD, channelId: CHANNEL });
  for (let i = 0; i < 20 && !c.store.bindingFor('discord', CHANNEL); i++) await flush();
  // These arrive while the backfill is still fetching.
  const live = [plain, question, c.message('newer')].map((d) => c.dc.handleDispatch('MESSAGE_CREATE', d));
  release();
  await bound;
  await Promise.all(live);
  await c.dc.idle();
  assert.deepStrictEqual((await c.messages()).map((e) => [e.text, e.mentioned]), [
    ['plain one', false],
    ['a question', false],
    ['a question', true],
    ['newer', false],
  ]);
});

test('offline, threads and unbound-dm texts go out once per channel per 60 s', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  await c.handle(c.mention(`<@${APP_ID}> one`));
  await c.handle(c.mention(`<@${APP_ID}> two`));
  await c.handle(c.mention(`<@${APP_ID}> in a thread`, { channel: THREAD }));
  await c.handle(c.mention(`<@${APP_ID}> in a thread again`, { channel: THREAD }));
  await c.handle(c.message('hi', { dm: true }));
  await c.handle(c.message('hello?', { dm: true }));
  assert.deepStrictEqual(c.texts(), [ANNOUNCE, OFFLINE, THREADS, NO_CODE]);
  // Both questions were still published as missed.
  assert.deepStrictEqual((await c.messages()).map((e) => e.missed), [true, true]);
  c.clock.t += 61 * 1000;
  await c.handle(c.mention(`<@${APP_ID}> three`));
  await c.handle(c.mention(`<@${APP_ID}> thread`, { channel: THREAD }));
  await c.handle(c.message('anyone?', { dm: true }));
  assert.deepStrictEqual(c.texts(), [ANNOUNCE, OFFLINE, THREADS, NO_CODE, OFFLINE, THREADS, NO_CODE]);
});

test('an unbound direct chat that was bound before gets the disconnected text', async (t) => {
  const c = await setup(t);
  await c.handle(c.message(`connect ${c.store.createLink(c.sid, 'dm')}`, { dm: true }));
  c.store.unbind('discord', DM_CHANNEL);
  await c.handle(c.message('still there?', { dm: true }));
  assert.deepStrictEqual(c.texts(), [GREET, DISCONNECTED]);
});

// A limiter whose waits hold until release(): the first send in a channel goes
// out at once, the next one waits in the limiter, the rest wait in the queue.
async function gatedSetup(t) {
  let release;
  const gate = new Promise((r) => (release = r));
  const box = {};
  const c = await setup(t, {
    limiterSleep: async (ms) => {
      await gate;
      box.c.clock.t += ms;
    },
  });
  box.c = c;
  c.release = release;
  c.notice = async () => {
    // An unknown code: a notice that is not throttled.
    const d = c.mention(`<@${APP_ID}> connect ${'f'.repeat(32)}`, { channel: CHANNEL_B });
    await c.dc.handleDispatch('MESSAGE_CREATE', d);
    return d.id;
  };
  c.answer = (text) => c.dc.send({ chatId: CHANNEL_B, text });
  return c;
}

test('a full outgoing queue drops the oldest waiting notice, never an answer', async (t) => {
  const c = await gatedSetup(t);
  const answers = [await c.answer('a0')];
  const n = [await c.notice()]; // waits in the limiter
  for (let i = 1; i <= 5; i++) n.push(await c.notice());
  for (let i = 1; i <= 5; i++) answers.push(c.answer(`a${i}`));
  for (let i = 6; i <= 15; i++) n.push(await c.notice()); // 20 waiting now
  n.push(await c.notice()); // n16: n1 is dropped
  answers.push(c.answer('a6')); // n2 is dropped
  c.release();
  await Promise.all(answers);
  await c.dc.idle();
  const sent = c.fake.sent.map((s) => (s.body.content === INVALID ? s.body.message_reference.message_id : s.body.content));
  assert.deepStrictEqual(sent, [
    'a0',
    n[0],
    n[3],
    n[4],
    n[5],
    'a1',
    'a2',
    'a3',
    'a4',
    'a5',
    ...n.slice(6, 17),
    'a6',
  ]);
  assert.strictEqual(c.logs.filter((l) => l === `discord notice to ${CHANNEL_B} dropped: queue full`).length, 2);
});

test('when only answers wait in a full queue, a new notice is dropped and answers still go out', async (t) => {
  const c = await gatedSetup(t);
  const answers = [await c.answer('a0')];
  for (let i = 1; i <= 21; i++) answers.push(c.answer(`a${i}`)); // a1 in the limiter, 20 waiting
  await c.notice();
  answers.push(c.answer('a22'));
  c.release();
  const results = await Promise.all(answers);
  await c.dc.idle();
  assert.ok(results.every((r) => r.ok));
  assert.deepStrictEqual(c.texts(), Array.from({ length: 23 }, (_, i) => `a${i}`));
});

test('backfilled names use a nick seen earlier in the guild, else global_name, else username', async (t) => {
  const c = await setup(t);
  // Seen live (in a channel another session has bound): Bob's server nick.
  const other = c.store.createSession({ owner: 'Zed', title: 'other' });
  await c.handle(c.mention(`<@${APP_ID}> connect ${c.store.createLink(other.id, 'group')}`, { channel: CHANNEL_B }));
  await c.handle(c.message('hey', { channel: CHANNEL_B, extra: { member: { nick: 'Bobby' } } }));
  const old = (author, content, id) => ({ id, channel_id: CHANNEL, author, content, type: 0, mentions: [], timestamp: '2026-12-08T09:00:00.000Z' });
  const DAVE = { id: '1300000000000000033', username: 'dave', global_name: 'Dave G' };
  c.fake.history[CHANNEL] = [
    old(DAVE, 'third', '1300000000000000402'),
    old(CAROL, 'second', '1300000000000000401'),
    old(BOB, 'first', '1300000000000000400'),
  ];
  // Carol connects (a live message with member and no nick resets only her entry).
  const code = c.store.createLink(c.sid, 'group');
  await c.handle(c.mention(`<@${APP_ID}> connect ${code}`, { author: CAROL }));
  await c.hub.poll(c.sid, 0, 0);
  // Live, with member: the nick (or global_name when there is none).
  await c.handle(c.message('live', { extra: { member: { nick: 'Bobby' } } }));
  await c.handle(c.message('live too', { author: DAVE, extra: { member: { nick: null } } }));
  assert.deepStrictEqual((await c.messages()).map((e) => [e.text, e.from.name]), [
    ['first', 'Bobby'],
    ['second', 'carol'],
    ['third', 'Dave G'],
    ['live', 'Bobby'],
    ['live too', 'Dave G'],
  ]);
});

test('the not-connected text goes out once per channel per 60 s', async (t) => {
  const c = await setup(t);
  await c.handle(c.mention(`<@${APP_ID}> hi`, { channel: CHANNEL_B }));
  await c.handle(c.mention(`<@${APP_ID}> hello?`, { channel: CHANNEL_B }));
  await c.handle(c.mention(`<@${APP_ID}> hi`)); // another channel has its own window
  assert.deepStrictEqual(c.texts(), [NOT_CONNECTED, NOT_CONNECTED]);
  c.clock.t += 61 * 1000;
  await c.handle(c.mention(`<@${APP_ID}> anyone?`, { channel: CHANNEL_B }));
  assert.deepStrictEqual(c.texts(), [NOT_CONNECTED, NOT_CONNECTED, NOT_CONNECTED]);
});

const MISSING = (code) => () => ({ status: 403, body: { code, message: 'Missing' } });
const postsTo = (c, channel) =>
  c.fake.callsTo('POST /channels/:id/messages').filter((call) => call.path === `/channels/${channel}/messages`).length;

test('after a 50013 send failure no bot notices go to that channel for 10 minutes; answers are still tried', async (t) => {
  const c = await setup(t);
  c.fake.respond('POST /channels/:id/messages', MISSING(50013));
  await c.handle(c.mention(`<@${APP_ID}> hi`, { channel: CHANNEL_B }));
  assert.strictEqual(postsTo(c, CHANNEL_B), 1);
  c.clock.t += 61 * 1000;
  await c.handle(c.mention(`<@${APP_ID}> hi again`, { channel: CHANNEL_B }));
  await c.handle(c.mention(`<@${APP_ID}> connect ${'f'.repeat(32)}`, { channel: CHANNEL_B }));
  assert.strictEqual(postsTo(c, CHANNEL_B), 1, 'muted: no notice attempted');
  // Another channel is not muted.
  await c.handle(c.mention(`<@${APP_ID}> hi`));
  assert.strictEqual(postsTo(c, CHANNEL), 1);
  // A session's answer is still attempted.
  const res = await c.dc.send({ chatId: CHANNEL_B, text: 'answer' });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(postsTo(c, CHANNEL_B), 2);
  // Ten minutes after the last refusal the channel is tried again.
  c.clock.t += 10 * 60 * 1000 + 1;
  await c.handle(c.mention(`<@${APP_ID}> later`, { channel: CHANNEL_B }));
  assert.strictEqual(postsTo(c, CHANNEL_B), 3);
});

test('a successful answer clears the mute', async (t) => {
  const c = await setup(t);
  c.fake.respond('POST /channels/:id/messages', MISSING(50001));
  await c.handle(c.mention(`<@${APP_ID}> hi`, { channel: CHANNEL_B }));
  c.fake.respond('POST /channels/:id/messages', null);
  assert.strictEqual((await c.dc.send({ chatId: CHANNEL_B, text: 'answer' })).ok, true);
  c.clock.t += 61 * 1000;
  await c.handle(c.mention(`<@${APP_ID}> hi again`, { channel: CHANNEL_B }));
  assert.deepStrictEqual(c.texts(), ['answer', NOT_CONNECTED]);
});

test('other send failures do not mute the channel', async (t) => {
  const c = await setup(t);
  c.fake.respond('POST /channels/:id/messages', () => ({ status: 400, body: { code: 50035, message: 'Invalid Form Body' } }));
  await c.handle(c.mention(`<@${APP_ID}> hi`, { channel: CHANNEL_B }));
  c.clock.t += 61 * 1000;
  await c.handle(c.mention(`<@${APP_ID}> hi again`, { channel: CHANNEL_B }));
  assert.strictEqual(postsTo(c, CHANNEL_B), 2);
});

test('after a refused reaction no reactions or notices are tried in that channel for 10 minutes', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  await c.hub.poll(c.sid, 0, 0);
  const reactionRoute = 'PUT /channels/:id/messages/:id/reactions/:id/@me';
  c.fake.respond(reactionRoute, MISSING(50013));
  await c.handle(c.mention(`<@${APP_ID}> one`));
  await c.handle(c.mention(`<@${APP_ID}> two`));
  assert.strictEqual(c.fake.callsTo(reactionRoute).length, 1);
  // Questions are still published.
  assert.strictEqual((await c.messages()).length, 2);
  // Offline now: the offline notice is not tried either.
  c.clock.t += 61 * 1000;
  await c.handle(c.mention(`<@${APP_ID}> three`));
  assert.deepStrictEqual(c.texts(), [ANNOUNCE]);
  c.clock.t += 10 * 60 * 1000;
  c.fake.respond(reactionRoute, null);
  await c.hub.poll(c.sid, 0, 0);
  await c.handle(c.mention(`<@${APP_ID}> four`));
  assert.strictEqual(c.fake.callsTo(reactionRoute).length, 2);
});

test('nicknames are remembered only in guilds with a bound channel and dropped when the last binding goes', async (t) => {
  const c = await setup(t);
  const nicks = () => c.dc.cacheView().members.get(GUILD);
  const nickMsg = (author, nick, channel = CHANNEL_B) => c.message('hey', { channel, author, extra: { member: { nick } } });
  await c.handle(nickMsg(BOB, 'Bobby'));
  assert.strictEqual(nicks(), undefined, 'no binding in the guild: nothing kept');
  await c.bindGroup(CHANNEL);
  await c.bindGroup(CHANNEL_B);
  await c.handle(nickMsg(BOB, 'Bobby'));
  assert.deepStrictEqual([...nicks()], [[BOB.id, 'Bobby']]);
  // One binding goes: the other still keeps the guild's nicknames.
  await c.handle({ id: CHANNEL, type: 0, guild_id: GUILD, name: 'general' }, 'CHANNEL_DELETE');
  assert.strictEqual(nicks().size, 1);
  // The last one goes: dropped at once.
  await c.handle({ id: CHANNEL_B, type: 0, guild_id: GUILD, name: 'random' }, 'CHANNEL_DELETE');
  assert.strictEqual(nicks(), undefined);
});

test('nicknames of a guild whose last binding was unlinked by the owner are dropped on the next message', async (t) => {
  const c = await setup(t);
  await c.bindGroup(CHANNEL);
  await c.handle(c.message('hey', { channel: CHANNEL_B, extra: { member: { nick: 'Bobby' } } }));
  assert.strictEqual(c.dc.cacheView().members.get(GUILD).size, 1);
  c.store.unbind('discord', CHANNEL); // what the relay's unlink route does
  await c.handle(c.message('hey', { channel: CHANNEL_B, author: CAROL, extra: { member: { nick: 'Caz' } } }));
  assert.strictEqual(c.dc.cacheView().members.get(GUILD), undefined);
});

test('the channel cache keeps only id, guild, name, type and parent, and is capped oldest first', async (t) => {
  const c = await setup(t, { discord: { channelCacheMax: 3 } });
  const view = c.dc.cacheView();
  assert.deepStrictEqual([...view.channels.keys()], [CHANNEL, CHANNEL_B, THREAD]);
  const X1 = '1300000000000000091';
  const X2 = '1300000000000000092';
  const big = { topic: 'x'.repeat(1000), permission_overwrites: [{ id: GUILD, allow: '0', deny: '0' }], position: 3 };
  await c.handle({ id: X1, type: 0, guild_id: GUILD, name: 'one', parent_id: '1300000000000000099', ...big }, 'CHANNEL_CREATE');
  await c.handle({ id: X2, type: 0, guild_id: GUILD, name: 'two', ...big }, 'CHANNEL_CREATE');
  assert.deepStrictEqual([...view.channels.keys()], [THREAD, X1, X2]);
  assert.deepStrictEqual(view.channels.get(X1), {
    guildId: GUILD,
    name: 'one',
    type: 0,
    parentId: '1300000000000000099',
  });
  // An evicted channel is looked up again on its next message.
  c.fake.channels[CHANNEL] = { id: CHANNEL, type: 0, guild_id: GUILD, name: 'general', topic: 'long' };
  await c.handle(c.mention(`<@${APP_ID}> hi`));
  assert.strictEqual(c.fake.callsTo('GET /channels/:id').length, 1);
  assert.deepStrictEqual(c.texts(), [NOT_CONNECTED]);
  assert.strictEqual(view.channels.size, 3);
  assert.deepStrictEqual(view.channels.get(CHANNEL), { guildId: GUILD, name: 'general', type: 0, parentId: null });
});

test('a binding whose channel left the cache is still unbound when its guild is deleted', async (t) => {
  const c = await setup(t, { discord: { channelCacheMax: 2 } });
  await c.bindGroup(CHANNEL); // CHANNEL was evicted at GUILD_CREATE and looked up again
  await c.handle({ id: '1300000000000000091', type: 0, guild_id: GUILD, name: 'a' }, 'CHANNEL_CREATE');
  await c.handle({ id: '1300000000000000092', type: 0, guild_id: GUILD, name: 'b' }, 'CHANNEL_CREATE');
  assert.ok(!c.dc.cacheView().channels.has(CHANNEL));
  await c.handle({ id: GUILD }, 'GUILD_DELETE');
  assert.strictEqual(c.store.bindingFor('discord', CHANNEL), null);
});

test('the guild cache keeps only the name, the bot role id, the preferred locale, the owner and the managing roles', async (t) => {
  const c = await setup(t);
  const managers = new Set([ROLE_MODS]);
  assert.deepStrictEqual(c.dc.cacheView().guilds.get(GUILD), { name: 'Team', roleId: ROLE_BOT, locale: null, ownerId: OWNER.id, managers });
  await c.handle({ id: GUILD, name: 'Team 2', roles: [], members: [], description: 'x', preferred_locale: 'de' }, 'GUILD_UPDATE');
  assert.deepStrictEqual(c.dc.cacheView().guilds.get(GUILD), { name: 'Team 2', roleId: ROLE_BOT, locale: 'de', ownerId: OWNER.id, managers });
  await c.handle({ guild_id: GUILD, role: { id: ROLE_MODS, permissions: '0' } }, 'GUILD_ROLE_UPDATE');
  assert.deepStrictEqual(c.dc.cacheView().guilds.get(GUILD).managers, new Set());
  await c.handle({ guild_id: GUILD, role: { id: ROLE_MODS, permissions: '8' } }, 'GUILD_ROLE_UPDATE');
  assert.deepStrictEqual(c.dc.cacheView().guilds.get(GUILD).managers, managers);
  await c.handle({ guild_id: GUILD, role_id: ROLE_MODS }, 'GUILD_ROLE_DELETE');
  assert.deepStrictEqual(c.dc.cacheView().guilds.get(GUILD).managers, new Set());
});

const G2 = '1300000000000000060';
const GONE = '1300000000000000070';
const GONE_CH = '1300000000000000071';
const LEGACY_CH = '1300000000000000072';
const DM2 = '1300000000000000073';
const ready = (guilds) => ({ session_id: 's2', resume_gateway_url: 'wss://resume.example', user: BOT_USER, guilds });
const fakeTimers = () => {
  const timers = [];
  return {
    timers,
    discord: {
      setTimer: (fn, ms) => {
        const timer = { fn, ms, cleared: false };
        timers.push(timer);
        return timer;
      },
      clearTimer: (timer) => {
        if (timer) timer.cleared = true;
      },
    },
  };
};

async function orphanSetup(t, opts) {
  const c = await setup(t, opts);
  await c.bindGroup(CHANNEL);
  c.store.bind('discord', GONE_CH, c.sid, { kind: 'group', title: 'Gone #x', guildId: GONE });
  c.store.bind('discord', LEGACY_CH, c.sid, { kind: 'group', title: 'Old #y' }); // no guild recorded
  c.store.bind('discord', DM2, c.sid, { kind: 'dm', title: 'Bob' });
  // Acknowledge what binding published; only later events count below.
  const seen = (await c.hub.poll(c.sid, 0, 0)).events;
  await c.hub.poll(c.sid, seen.at(-1).seq, 0);
  c.newEvents = async () => (await c.events()).map(({ seq, ...e }) => e);
  c.guildCreate = () => c.handle({ id: GUILD, name: 'Team', roles: [], channels: [{ id: CHANNEL, type: 0, name: 'general' }] }, 'GUILD_CREATE');
  c.bound = () => [CHANNEL, GONE_CH, LEGACY_CH, DM2].filter((id) => c.store.bindingFor('discord', id));
  return c;
}

test('on READY, once every guild has arrived, channel bindings in guilds the bot is no longer in are unbound', async (t) => {
  const c = await orphanSetup(t);
  await c.handle(ready([{ id: GUILD, unavailable: true }, { id: G2, unavailable: true }]), 'READY');
  assert.deepStrictEqual(c.bound(), [CHANNEL, GONE_CH, LEGACY_CH, DM2], 'waits for the guilds');
  await c.guildCreate();
  assert.deepStrictEqual(c.bound(), [CHANNEL, GONE_CH, LEGACY_CH, DM2], 'one guild still to come');
  await c.handle({ id: G2, name: 'Two', roles: [], channels: [] }, 'GUILD_CREATE');
  // The guild that is gone loses its binding; a binding without a known
  // guild and the direct chat stay.
  assert.deepStrictEqual(c.bound(), [CHANNEL, LEGACY_CH, DM2]);
  assert.strictEqual(c.store.wasBound('discord', GONE_CH), true);
  assert.deepStrictEqual(await c.newEvents(), [
    { type: 'unbound', chat: { platform: 'discord', id: GONE_CH, kind: 'group', title: 'Gone #x' } },
  ]);
});

test('RESUMED and later guild joins do not run the orphan check', async (t) => {
  const c = await orphanSetup(t);
  await c.handle({}, 'RESUMED');
  await c.handle({ id: G2, name: 'Two', roles: [], channels: [] }, 'GUILD_CREATE');
  assert.deepStrictEqual(c.bound(), [CHANNEL, GONE_CH, LEGACY_CH, DM2]);
});

test('a guild unavailable in READY is waited for and never treated as removed; after 60 s nothing unseen is unbound', async (t) => {
  const ft = fakeTimers();
  const c = await orphanSetup(t, { discord: ft.discord });
  await c.handle(ready([{ id: GUILD, unavailable: true }]), 'READY');
  // Still in an outage: these say nothing about removal.
  await c.handle({ id: GUILD, unavailable: true }, 'GUILD_CREATE');
  await c.handle({ id: GUILD, unavailable: true }, 'GUILD_DELETE');
  const timer = ft.timers.at(-1);
  assert.strictEqual(timer.ms, 60 * 1000);
  assert.deepStrictEqual(c.bound(), [CHANNEL, GONE_CH, LEGACY_CH, DM2]);
  timer.fn();
  await c.dc.idle();
  assert.deepStrictEqual(c.bound(), [CHANNEL, GONE_CH, LEGACY_CH, DM2]);
  assert.deepStrictEqual(await c.newEvents(), []);
  assert.ok(c.logs.some((l) => l.includes('not every guild arrived')));
  // The guild arriving late changes nothing either: the check ran once.
  await c.guildCreate();
  assert.deepStrictEqual(c.bound(), [CHANNEL, GONE_CH, LEGACY_CH, DM2]);
});

test('the READY wait timer is cleared when every guild arrives', async (t) => {
  const ft = fakeTimers();
  const c = await orphanSetup(t, { discord: ft.discord });
  await c.handle(ready([{ id: GUILD, unavailable: true }]), 'READY');
  await c.guildCreate();
  assert.strictEqual(ft.timers.at(-1).cleared, true);
  assert.deepStrictEqual(c.bound(), [CHANNEL, LEGACY_CH, DM2]);
});

// ---- language ------------------------------------------------------------------

const { textsFor } = require('../lib/relay/texts');
const ZH = textsFor('zh-Hans');

test('a guild whose preferred_locale is zh-TW gets Simplified Chinese; GUILD_UPDATE changes it; DMs stay English', async (t) => {
  const c = await setup(t);
  await c.handle({ id: GUILD, name: 'Team', preferred_locale: 'zh-TW' }, 'GUILD_UPDATE');
  await c.handle(c.mention(`<@${APP_ID}> hi`));
  assert.deepStrictEqual(c.texts(), [ZH.DISCORD_TEXT.notConnected]);
  await c.handle(c.mention(`<@${APP_ID}> hi`, { channel: THREAD }));
  assert.strictEqual(c.texts()[1], ZH.DISCORD_TEXT.threads);
  await c.handle({ id: GUILD, name: 'Team', preferred_locale: 'zh-CN' }, 'GUILD_UPDATE');
  await c.bindGroup(CHANNEL_B);
  const session = c.store.getSession(c.sid);
  assert.strictEqual(c.texts()[2], ZH.DISCORD_TEXT.announce(session, 'OneTagAi'));
  await c.handle(c.mention(`<@${APP_ID}> question`, { channel: CHANNEL_B }));
  assert.strictEqual(c.texts()[3], ZH.TEXT.offline(session));
  await c.handle(c.message('hello?', { dm: true }));
  assert.strictEqual(c.texts()[4], NO_CODE);
});

test('a guild without preferred_locale gets English', async (t) => {
  const c = await setup(t);
  await c.handle(c.mention(`<@${APP_ID}> hi`));
  assert.deepStrictEqual(c.texts(), [NOT_CONNECTED]);
});

test('a bot message that gets a 5xx is sent again by the send path; it is delivered once', async (t) => {
  const c = await setup(t);
  let n = 0;
  c.fake.respond('POST /channels/:id/messages', () =>
    ++n <= 2 ? { status: 502, body: { message: 'Bad Gateway' } } : { status: 200, body: { id: '1300000000000000900' } },
  );
  const res = await c.dc.send({ chatId: CHANNEL, replyTo: null, text: 'hi' });
  assert.deepStrictEqual(res, { ok: true, messageIds: ['1300000000000000900'] });
  assert.strictEqual(n, 3);
});

// ---- overheard messages --------------------------------------------------------

const MENTIONS_ONLY = 'Mentions only: the session answers here only when someone mentions me or replies to me. To have it answer whenever a message is meant for it, send @OneTagAi listen';
const LISTENING = 'Listening: the session looks at every message here and answers when one is meant for it. Mentioning me always works. For mentions only, send @OneTagAi mentions only';
const NO_MENTIONS = 'Only a server admin can change this.';

test('unmentioned channel messages reach a capable session as one overheard event, with no API call', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  await c.dc.idle();
  await c.listen();
  const calls = c.fake.calls.length;
  const a = c.message('who broke main?');
  const b = c.message('no idea', { author: CAROL });
  await c.handle(a);
  c.timers.advance(2000);
  await c.handle(b);
  c.timers.advance(3999);
  assert.deepStrictEqual(await c.overheard(), []);
  c.timers.advance(1);
  const [ev] = await c.overheard();
  assert.deepStrictEqual(ev.messageIds, [a.id, b.id]);
  assert.strictEqual(ev.messageId, b.id);
  assert.strictEqual(ev.chat.id, CHANNEL);
  assert.strictEqual(c.fake.calls.length, calls, 'no REST call per overheard message');
  // A reply to it answers the last message.
  const res = await c.dc.send({ chatId: CHANNEL, replyTo: ev.messageId, text: 'answer' });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(c.fake.sent.at(-1).body.message_reference.message_id, b.id);
});

test('a mention during the window is delivered at once and absorbs the held messages', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  await c.listen();
  await c.handle(c.message('build is red'));
  await c.handle(c.mention(`<@${APP_ID}> why?`));
  c.timers.advance(30000);
  assert.deepStrictEqual(await c.overheard(), []);
  const q = (await c.messages()).find((e) => e.mentioned);
  assert.strictEqual(q.text, 'why?');
});

test('old CLIs, offline sessions, bots, webhooks, DMs and threads never get overheard events; no bot text', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  await c.events(); // an old CLI: no flag
  await c.handle(c.message('hello'));
  c.timers.advance(30000);
  assert.deepStrictEqual((await c.events()).filter((e) => e.type === 'overheard'), []);
  await c.listen();
  await c.handle(c.message('beep', { author: { id: '1300000000000000090', username: 'b', bot: true } }));
  await c.handle(c.message('hook', { extra: { webhook_id: '1' } }));
  await c.handle(c.message('mine', { author: BOT_USER }));
  await c.handle(c.message('in a thread', { channel: THREAD }));
  await c.handle(c.message('edited'), 'MESSAGE_UPDATE');
  c.timers.advance(30000);
  assert.deepStrictEqual(await c.overheard(), []);
  c.clock.t += 60_000; // offline
  await c.handle(c.message('anyone?'));
  c.timers.advance(30000);
  assert.deepStrictEqual(await c.overheard(), []);
  const sent = c.texts().filter((x) => x !== ANNOUNCE);
  assert.deepStrictEqual(sent, []);
  // Back online: an ordinary message is offered, and only it.
  await c.listen();
  const plain = c.message('an ordinary message');
  await c.handle(plain);
  c.timers.advance(30000);
  assert.deepStrictEqual((await c.overheard()).map((e) => e.messageIds), [[plain.id]]);
});

test('switching to mentions only drops what is held and tells the CLI', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  await c.listen();
  await c.handle(c.message('held for a moment'));
  await c.handle(c.mention(`<@${APP_ID}> mentions only`, { author: OWNER }));
  c.timers.advance(30000);
  const evs = await c.events(c.sid, { overheard: true });
  assert.deepStrictEqual(evs.filter((e) => e.type === 'overheard'), []);
  assert.strictEqual(evs.filter((e) => e.type === 'overheard_off').length, 1);
});

test('@everyone with Manage Server, or a role with only Administrator, may switch', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  const ROLE_ADMIN = '1300000000000000042';
  await c.handle({ guild_id: GUILD, role: { id: ROLE_ADMIN, name: 'admins', permissions: '8' } }, 'GUILD_ROLE_CREATE');
  const admin = c.mention(`<@${APP_ID}> mentions only`, { author: CAROL });
  admin.member = { nick: null, roles: [ROLE_ADMIN] };
  await c.handle(admin);
  assert.deepStrictEqual(c.texts().slice(-1), [MENTIONS_ONLY]);
  assert.strictEqual(c.store.mentionsOnly('discord', CHANNEL), true);
  // Nobody else yet: Bob, no roles, is refused.
  await c.handle(c.mention(`<@${APP_ID}> listen`));
  assert.deepStrictEqual(c.texts().slice(-1), [NO_MENTIONS]);
  await c.handle({ guild_id: GUILD, role: { id: GUILD, name: '@everyone', permissions: '32' } }, 'GUILD_ROLE_UPDATE');
  await c.handle(c.mention(`<@${APP_ID}> listen`));
  assert.deepStrictEqual(c.texts().slice(-1), [LISTENING]);
  assert.strictEqual(c.store.mentionsOnly('discord', CHANNEL), false);
});

test('"@bot mentions only" and "@bot listen" switch for the server owner or a Manage Server role; others are refused', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  await c.handle(c.mention(`<@${APP_ID}> mentions only`));
  assert.deepStrictEqual(c.texts().slice(-1), [NO_MENTIONS]);
  assert.strictEqual(c.store.mentionsOnly('discord', CHANNEL), false);
  await c.handle(c.mention(`<@${APP_ID}> Mentions only`, { author: OWNER }));
  assert.deepStrictEqual(c.texts().slice(-1), [MENTIONS_ONLY]);
  assert.strictEqual(c.store.mentionsOnly('discord', CHANNEL), true);
  await c.listen();
  await c.handle(c.message('just chatting'));
  c.timers.advance(30000);
  assert.deepStrictEqual(await c.overheard(), []);
  const mod = c.message('', { author: CAROL, mentions: [BOT_USER], extra: { content: `<@${APP_ID}> listen`, member: { nick: null, roles: [ROLE_MODS] } } });
  await c.handle(mod);
  assert.deepStrictEqual(c.texts().slice(-1), [LISTENING]);
  assert.strictEqual(c.store.mentionsOnly('discord', CHANNEL), false);
  // Never published as a message.
  const texts = (await c.messages()).map((e) => e.text);
  assert.ok(!texts.some((x) => /mentions only|listen/i.test(x)));
});
