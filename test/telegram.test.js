'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createFakeTelegram } = require('./fake-telegram');
const { createTelegram } = require('../lib/relay/telegram');
const { createStore } = require('../lib/relay/store');
const { createHub } = require('../lib/relay/hub');
const { createLimiter } = require('../lib/relay/ratelimit');
const { createClaims } = require('../lib/relay/claims');
const { createFakeTimers } = require('./fake-timers');

const BOT = 'OneTagBot';
const GROUP = { id: -100, type: 'supergroup', title: 'Team' };
const BOB = { id: 1, is_bot: false, first_name: 'Bob', last_name: 'Lee', username: 'bob' };
const BOB_DM = { id: 1, type: 'private', first_name: 'Bob', last_name: 'Lee', username: 'bob' };
const ANNA = { id: 2, is_bot: false, first_name: 'Anna', username: 'anna' };
const CAROL = { id: 3, is_bot: false, first_name: 'Carol', username: 'carol' };
const NO_CODE = 'Only the person who added me or a group admin can get a connect code.';
const NO_DISCONNECT = 'Only the person who added me or a group admin can disconnect.';
const DISCONNECTED_NEW = 'Disconnected. Send /connect for a new code.';
const NOT_BOUND = "This chat isn't connected.";
const DISCONNECTED_DM = "Disconnected. Open a link from a session's owner to talk to a session again.";

const HELP_TEXT = [
  "OneTag connects an AI session to a chat. People mention me, and the answer comes from the session running on its owner's computer, with all its context and memory.",
  '',
  'Connect your own session (Claude Code):',
  `1. Add me to a group. I post a connect code (send /connect@${BOT} for a new one).`,
  '2. Tell your session to run: npx -y onetagai connect <code>',
  `3. In the group, mention @${BOT} to ask, or reply to one of my messages.`,
  '',
  'Want a direct chat instead? In the session run "npx -y onetagai connect" and send the direct link it prints to someone.',
  `To disconnect a group, the person who added me or a group admin sends /disconnect@${BOT}. In a direct chat, send /disconnect.`,
  '',
  'Got a link from someone? Open it and type your question.',
  '',
  'I read the messages in a connected chat so the session has context. To stop, the owner runs: npx -y onetagai stop',
].join('\n');
const ANNOUNCE = `Connected to Ann's session "billing bug". Just ask here: the session answers when a message is meant for it, and mentioning @${BOT} always works. I read messages in this chat for context. For mentions only, send /mentions@${BOT}.`;
const GREET = `You're talking to Ann's session "billing bug". Just type your question.`;
const CODE_TEXT = (code) =>
  [
    'To connect this group to your AI session, tell the session to run:',
    '',
    'npx -y onetagai connect ' + code,
    '',
    `The code works once, for 15 minutes. Send /connect@${BOT} for a new one.`,
  ].join('\n');
const JOINED = (code) =>
  "Hi, I'm OneTag. I bring an AI session into this chat: people mention me and the answer comes from the session on its owner's computer.\n\n" +
  CODE_TEXT(code);
const NOT_CONNECTED = (code) => "I'm not connected to a session here yet.\n\n" + CODE_TEXT(code);
const ALREADY = 'This chat is already connected to Ann\'s session "billing bug". To switch, its owner runs: npx -y onetagai unlink';
const CONNECT_IN_GROUP = 'Add me to a group and send /connect there: I will give you a code for your AI session.';
// The formatted code inside a bot text.
const codeIn = (text) => /npx -y onetagai connect ([A-Z0-9]{4}-[A-Z0-9]{4})/.exec(text)[1];

// Everything a test needs, wired to a fake Telegram. The limiter's clock
// advances instantly, so nothing waits in real time.
async function setup(t, { sleep: limiterSleep, options = {} } = {}) {
  const clock = { t: 1_000_000 };
  const now = () => clock.t;
  const sleep = async (ms) => {
    clock.t += ms;
  };
  const fake = await createFakeTelegram({ id: 999, username: BOT });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onetag-tg-'));
  const store = createStore(path.join(dir, 'store.json'), { now });
  const timers = createFakeTimers(clock);
  const hub = createHub({ now, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
  const limiter = createLimiter({ now, sleep: limiterSleep || sleep });
  const claims = createClaims({ now });
  const logs = [];
  const tg = createTelegram({
    token: 'TEST',
    username: BOT,
    apiBase: fake.url,
    store,
    hub,
    limiter,
    log: (...args) => logs.push(args),
    now,
    claims,
    joinDelayMs: 0,
    ...options,
  });
  await tg.start();
  t.after(async () => {
    await tg.stop();
    await fake.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const session = store.createSession({ owner: 'Ann', title: 'billing bug' });
  let nextMessageId = 1;
  const ctx = { clock, timers, fake, store, hub, tg, logs, claims, sid: session.id };

  ctx.message = (text, { chat = GROUP, from = BOB, entities, reply, extra } = {}) => ({
    message: {
      message_id: nextMessageId++,
      date: 1700000000,
      chat,
      from,
      ...(text === undefined ? {} : { text }),
      ...(entities ? { entities } : {}),
      ...(reply ? { reply_to_message: reply } : {}),
      ...extra,
    },
  });
  // A message whose @OneTagBot token carries a mention entity, as Telegram sends it.
  ctx.mention = (text, opts = {}) => {
    const offset = text.toLowerCase().indexOf('@' + BOT.toLowerCase());
    return ctx.message(text, { ...opts, entities: [{ type: 'mention', offset, length: BOT.length + 1 }] });
  };
  ctx.bindGroup = async (chat = GROUP) => {
    const code = store.createLink(ctx.sid, 'group');
    await ctx.handle(ctx.message(`/start@${BOT} ${code}`, { chat }));
    return code;
  };
  // Handle an update and wait for the bot's background sends to settle.
  ctx.handle = async (update) => {
    await tg.handleUpdate(update);
    await tg.idle();
  };
  // The bot's own membership changing, as Telegram reports it.
  ctx.member = (oldStatus, newStatus, chat = GROUP, from = BOB) => ({
    my_chat_member: {
      chat,
      from,
      date: 1700000000,
      ...(oldStatus ? { old_chat_member: { user: { id: 999, is_bot: true }, status: oldStatus } } : {}),
      new_chat_member: { user: { id: 999, is_bot: true }, status: newStatus },
    },
  });
  ctx.events = async (sid = ctx.sid, opts) => (await hub.poll(sid, 0, 0, opts)).events;
  // A poll from a CLI that takes overheard events, its agent waiting.
  ctx.listen = (sid = ctx.sid) => hub.poll(sid, 0, 0, { overheard: true });
  ctx.overheard = async (sid = ctx.sid) =>
    (await hub.poll(sid, 0, 0, { overheard: true })).events.filter((e) => e.type === 'overheard');
  ctx.texts = () => fake.sent.map((b) => b.text);
  return ctx;
}

test('group start with a valid code binds and announces with the exact text', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  assert.deepStrictEqual(c.texts(), [ANNOUNCE]);
  assert.strictEqual(c.store.bindingFor('telegram', '-100').sessionId, c.sid);
  const events = await c.events();
  assert.strictEqual(events.length, 1);
  assert.strictEqual(events[0].type, 'bound');
  assert.deepStrictEqual(events[0].chat, { platform: 'telegram', id: '-100', kind: 'group', title: 'Team' });
});

test('second use of a group code replies "already been used" and keeps the first binding', async (t) => {
  const c = await setup(t);
  const code = await c.bindGroup();
  const other = c.store.createSession({ owner: 'Eve', title: 'x' });
  await c.handle(c.message(`/start@${BOT} ${code}`));
  assert.deepStrictEqual(c.texts(), [ANNOUNCE, 'This link has already been used.']);
  assert.strictEqual(c.store.bindingFor('telegram', '-100').sessionId, c.sid);
  assert.notStrictEqual(c.store.bindingFor('telegram', '-100').sessionId, other.id);
});

test('same code in a second group is rejected', async (t) => {
  const c = await setup(t);
  const code = await c.bindGroup();
  const second = { id: -200, type: 'group', title: 'Other' };
  await c.handle(c.message(`/start@${BOT} ${code}`, { chat: second }));
  assert.strictEqual(c.texts()[1], 'This link has already been used.');
  assert.strictEqual(c.fake.sent[1].chat_id, -200);
  assert.strictEqual(c.store.bindingFor('telegram', '-200'), null);
  assert.strictEqual(c.store.bindingFor('telegram', '-100').sessionId, c.sid);
});

test('expired and unknown group codes get their exact texts', async (t) => {
  const c = await setup(t);
  const code = c.store.createLink(c.sid, 'group');
  c.clock.t += 15 * 60 * 1000;
  await c.handle(c.message(`/start@${BOT} ${code}`));
  await c.handle(c.message(`/start@${BOT} nosuchcode`));
  const dmCode = c.store.createLink(c.sid, 'dm');
  await c.handle(c.message(`/start@${BOT} ${dmCode}`));
  assert.deepStrictEqual(c.texts(), [
    'This link has expired. Ask the owner for a new one.',
    "This link isn't valid.",
    "This link isn't valid.",
  ]);
  assert.strictEqual(c.store.bindingFor('telegram', '-100'), null);
});

test('a group bound to another session gets the bound_elsewhere text', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  const other = c.store.createSession({ owner: 'Eve', title: 'x' });
  const code = c.store.createLink(other.id, 'group');
  await c.handle(c.message(`/start ${code}`));
  assert.strictEqual(c.texts()[1], 'This chat is already connected to another session. Disconnect it first.');
  assert.strictEqual(c.store.bindingFor('telegram', '-100').sessionId, c.sid);
});

test('dm start binds and greets', async (t) => {
  const c = await setup(t);
  const code = c.store.createLink(c.sid, 'dm');
  await c.handle(c.message(`/start ${code}`, { chat: BOB_DM }));
  assert.deepStrictEqual(c.texts(), [GREET]);
  assert.strictEqual(c.store.bindingFor('telegram', '1').kind, 'dm');
  const events = await c.events();
  assert.strictEqual(events.length, 1);
  assert.strictEqual(events[0].type, 'guest_joined');
  assert.deepStrictEqual(events[0].chat, { platform: 'telegram', id: '1', kind: 'dm', title: 'Bob Lee' });
  assert.deepStrictEqual(events[0].from, { id: '1', name: 'Bob Lee' });
});

test('dm start without a code explains OneTag', async (t) => {
  const c = await setup(t);
  await c.handle(c.message('/start', { chat: BOB_DM }));
  assert.deepStrictEqual(c.texts(), [HELP_TEXT]);
});

test('/help answers in a direct chat, and in a group only when addressed to this bot', async (t) => {
  const c = await setup(t);
  await c.handle(c.message('/help', { chat: BOB_DM }));
  await c.handle(c.message('/help'));
  await c.handle(c.message('/help@SomeOtherBot'));
  await c.handle(c.message(`/help@${BOT}`));
  assert.deepStrictEqual(c.texts(), [HELP_TEXT, HELP_TEXT]);
  assert.deepStrictEqual(await c.events(), []);
});

test('dm start for a chat bound to another session switches it', async (t) => {
  const c = await setup(t);
  const first = c.store.createLink(c.sid, 'dm');
  await c.handle(c.message(`/start ${first}`, { chat: BOB_DM }));
  const other = c.store.createSession({ owner: 'Eve', title: 'refunds' });
  const second = c.store.createLink(other.id, 'dm');
  await c.handle(c.message(`/start ${second}`, { chat: BOB_DM }));
  assert.strictEqual(c.store.bindingFor('telegram', '1').sessionId, other.id);
  assert.strictEqual(c.texts()[1], `You're talking to Eve's session "refunds". Just type your question.`);
  const oldEvents = await c.events();
  assert.deepStrictEqual(oldEvents.map((e) => e.type), ['unbound']);
  const newEvents = await c.events(other.id);
  assert.deepStrictEqual(newEvents.map((e) => e.type), ['guest_joined']);
});

test('link for a blocked session is treated as invalid', async (t) => {
  const c = await setup(t);
  const code = c.store.createLink(c.sid, 'group');
  c.store.setBlocked(c.sid, true);
  await c.handle(c.message(`/start@${BOT} ${code}`));
  assert.deepStrictEqual(c.texts(), ["This link isn't valid."]);
  assert.strictEqual(c.store.bindingFor('telegram', '-100'), null);
});

test('group start again in a group bound to the same session announces again', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  await c.bindGroup();
  assert.deepStrictEqual(c.texts(), [ANNOUNCE, ANNOUNCE]);
  assert.strictEqual(c.store.bindingFor('telegram', '-100').sessionId, c.sid);
});

test('start commands are not published as messages', async (t) => {
  const c = await setup(t);
  const code = await c.bindGroup();
  await c.handle(c.message(`/start@${BOT} ${code}`));
  await c.handle(c.message(`/start@OtherBot abc`));
  await c.handle(c.message(`/start`));
  const events = await c.events();
  assert.deepStrictEqual(events.map((e) => e.type), ['bound']);
});

test('plain group message is published with mentioned false and gets no reaction', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  await c.handle(c.message('hello all'));
  const events = (await c.events()).filter((e) => e.type === 'message');
  assert.strictEqual(events.length, 1);
  const e = events[0];
  assert.strictEqual(e.text, 'hello all');
  assert.strictEqual(e.mentioned, false);
  assert.strictEqual(e.missed, false);
  assert.strictEqual(e.replyTo, null);
  assert.deepStrictEqual(e.chat, { platform: 'telegram', id: '-100', kind: 'group', title: 'Team' });
  assert.deepStrictEqual(e.from, { id: '1', name: 'Bob Lee' });
  assert.strictEqual(typeof e.messageId, 'number');
  assert.strictEqual(e.ts, 1700000000 * 1000);
  assert.deepStrictEqual(c.fake.reactions, []);
  assert.deepStrictEqual(c.texts(), [ANNOUNCE]);
});

test('@mention is published with mentioned true and the mention stripped', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  await c.hub.poll(c.sid, 0, 0); // online, so no offline text
  await c.handle(c.mention(`@${BOT} what broke?`));
  await c.handle(c.mention('can you check @onetagbot'));
  await c.handle(c.mention(`ask @${BOT} later`));
  const events = (await c.events()).filter((e) => e.type === 'message');
  assert.deepStrictEqual(events.map((e) => e.text), ['what broke?', 'can you check', `ask @${BOT} later`]);
  assert.deepStrictEqual(events.map((e) => e.mentioned), [true, true, true]);
});

test('reply to the bot\'s own message counts as a mention', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  await c.hub.poll(c.sid, 0, 0);
  const botMsg = { message_id: 77, from: { id: 999, is_bot: true, first_name: 'OneTag', username: BOT }, chat: GROUP, text: 'earlier answer' };
  await c.handle(c.message('and then?', { reply: botMsg }));
  const otherMsg = { message_id: 78, from: { id: 2, is_bot: false, first_name: 'Cy' }, chat: GROUP, text: 'x'.repeat(2500) };
  await c.handle(c.message('agreed', { reply: otherMsg }));
  const events = (await c.events()).filter((e) => e.type === 'message');
  assert.strictEqual(events[0].mentioned, true);
  assert.deepStrictEqual(events[0].replyTo, { messageId: 77, fromName: 'OneTag', text: 'earlier answer' });
  assert.strictEqual(events[1].mentioned, false);
  assert.strictEqual(events[1].replyTo.fromName, 'Cy');
  assert.strictEqual(events[1].replyTo.text.length, 2000);
});

test('mention while online gets a 👀 reaction and no text', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  await c.hub.poll(c.sid, 0, 0);
  const update = c.mention(`@${BOT} hi`);
  await c.handle(update);
  assert.deepStrictEqual(c.fake.reactions, [
    { chat_id: -100, message_id: update.message.message_id, reaction: [{ type: 'emoji', emoji: '👀' }] },
  ]);
  assert.deepStrictEqual(c.texts(), [ANNOUNCE]);
  const events = (await c.events()).filter((e) => e.type === 'message');
  assert.strictEqual(events[0].missed, false);
});

test('a failed reaction does not stop the event being published', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  await c.hub.poll(c.sid, 0, 0);
  c.fake.failReactions = true;
  await c.handle(c.mention(`@${BOT} hi`));
  const events = (await c.events()).filter((e) => e.type === 'message');
  assert.strictEqual(events.length, 1);
  assert.strictEqual(events[0].mentioned, true);
  assert.ok(c.logs.length > 0);
});

test('mention while offline gets the offline text and missed true', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  const update = c.mention(`@${BOT} anyone?`);
  await c.handle(update);
  assert.deepStrictEqual(c.texts(), [ANNOUNCE, "Ann's session is offline right now."]);
  assert.deepStrictEqual(c.fake.sent[1].reply_parameters, {
    message_id: update.message.message_id,
    allow_sending_without_reply: true,
  });
  assert.deepStrictEqual(c.fake.reactions, []);
  const events = (await c.events()).filter((e) => e.type === 'message');
  assert.strictEqual(events[0].missed, true);
  assert.strictEqual(events[0].mentioned, true);
});

test('dm messages count as mentions', async (t) => {
  const c = await setup(t);
  const code = c.store.createLink(c.sid, 'dm');
  await c.handle(c.message(`/start ${code}`, { chat: BOB_DM }));
  await c.handle(c.message('how do refunds work?', { chat: BOB_DM }));
  const events = (await c.events()).filter((e) => e.type === 'message');
  assert.strictEqual(events[0].mentioned, true);
  assert.strictEqual(events[0].chat.kind, 'dm');
});

test('mention in an unbound chat gets the not-connected text with a code', async (t) => {
  const c = await setup(t);
  c.fake.members.set('-100:1', 'administrator');
  await c.handle(c.message('just chatting'));
  assert.deepStrictEqual(c.texts(), []);
  await c.handle(c.mention(`@${BOT} hello?`));
  await c.handle(c.message('hi', { chat: BOB_DM }));
  const code = codeIn(c.texts()[0]);
  assert.deepStrictEqual(c.texts(), [NOT_CONNECTED(code), HELP_TEXT]);
  assert.deepStrictEqual(c.claims.take(code.replace('-', '')), {
    platform: 'telegram',
    chat: { id: '-100', kind: 'group', title: 'Team' },
  });
});

test('mention after unbind gets the disconnected text', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  c.store.unbind('telegram', '-100');
  await c.handle(c.message('plain'));
  await c.handle(c.mention(`@${BOT} still there?`));
  assert.deepStrictEqual(c.texts(), [ANNOUNCE, 'This chat was disconnected from its session.']);
});

test('non-text and bot-authored messages are ignored', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  await c.handle(c.message(undefined, { extra: { photo: [{ file_id: 'p' }], caption: `@${BOT}` } }));
  await c.handle(c.mention(`@${BOT} beep`, { from: { id: 5, is_bot: true, first_name: 'Other' } }));
  await c.handle(c.message('news', { chat: { id: -300, type: 'channel', title: 'C' } }));
  const events = await c.events();
  assert.deepStrictEqual(events.map((e) => e.type), ['bound']);
  assert.deepStrictEqual(c.texts(), [ANNOUNCE]);
  assert.deepStrictEqual(c.fake.reactions, []);
});

test('send splits a 9000-char reply into 3 messages, first one replying to the question', async (t) => {
  const c = await setup(t);
  const text = 'a'.repeat(9000);
  const result = await c.tg.send({ chatId: '-100', replyTo: 42, text });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(c.fake.sent.length, 3);
  assert.strictEqual(result.messageIds.length, 3);
  assert.deepStrictEqual(c.fake.sent[0].reply_parameters, { message_id: 42, allow_sending_without_reply: true });
  assert.strictEqual(c.fake.sent[1].reply_parameters, undefined);
  assert.strictEqual(c.fake.sent[2].reply_parameters, undefined);
  assert.strictEqual(c.texts().join(''), text);
});

test('send uses no parse_mode', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  await c.tg.send({ chatId: '-100', text: '*bold* <b>x</b> _y_' });
  assert.strictEqual(c.fake.sent.length, 2);
  for (const body of c.fake.sent) assert.ok(!('parse_mode' in body));
  assert.strictEqual(c.fake.sent[1].text, '*bold* <b>x</b> _y_');
  assert.strictEqual(c.fake.sent[1].reply_parameters, undefined);
});

test('removal from a group unbinds', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  await c.handle(c.message('queued'));
  await c.handle({
    my_chat_member: {
      chat: GROUP,
      from: BOB,
      date: 1700000000,
      old_chat_member: { user: { id: 999, is_bot: true }, status: 'member' },
      new_chat_member: { user: { id: 999, is_bot: true }, status: 'kicked' },
    },
  });
  assert.strictEqual(c.store.bindingFor('telegram', '-100'), null);
  assert.strictEqual(c.store.wasBound('telegram', '-100'), true);
  const events = await c.events();
  assert.deepStrictEqual(events.map((e) => e.type), ['unbound']);
  assert.deepStrictEqual(events[0].chat, { platform: 'telegram', id: '-100', kind: 'group', title: 'Team' });
});

test('blocked session gets no reply at all', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  c.store.setBlocked(c.sid, true);
  await c.handle(c.mention(`@${BOT} offline mention`));
  await c.hub.poll(c.sid, 0, 0);
  await c.handle(c.mention(`@${BOT} online mention`));
  assert.deepStrictEqual(c.texts(), [ANNOUNCE]);
  assert.deepStrictEqual(c.fake.reactions, []);
});

test('linkFor builds t.me links and the poll loop feeds pushed updates', async (t) => {
  const c = await setup(t);
  assert.strictEqual(c.tg.linkFor('abc', 'group'), `https://t.me/${BOT}?startgroup=abc`);
  assert.strictEqual(c.tg.linkFor('abc', 'dm'), `https://t.me/${BOT}?start=abc`);
  const code = c.store.createLink(c.sid, 'group');
  c.fake.push(c.message(`/start@${BOT} ${code}`));
  const { events } = await c.hub.poll(c.sid, 0, 2000);
  assert.strictEqual(events[0].type, 'bound');
  await c.tg.idle();
  assert.deepStrictEqual(c.texts(), [ANNOUNCE]);
});

test('a rate-limited chat does not delay events for another chat', async (t) => {
  // A limiter sleep that never resolves: once chat A has used its slot, its
  // next send waits forever.
  const c = await setup(t, { sleep: () => new Promise(() => {}) });
  const groupB = { id: -200, type: 'group', title: 'B' };
  await c.bindGroup();
  await c.bindGroup(groupB);
  const timeout = (ms) =>
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('handleUpdate was blocked')), ms);
      timer.unref();
    });
  // Offline mention in A: its offline text is stuck behind A's limiter.
  await Promise.race([c.tg.handleUpdate(c.mention(`@${BOT} stuck?`)), timeout(1000)]);
  await Promise.race([c.tg.handleUpdate(c.message('meanwhile in B', { chat: groupB })), timeout(1000)]);
  const events = (await c.events()).filter((e) => e.type === 'message');
  assert.deepStrictEqual(events.map((e) => [e.chat.id, e.text]), [['-100', 'stuck?'], ['-200', 'meanwhile in B']]);
  assert.deepStrictEqual(c.texts(), [ANNOUNCE, ANNOUNCE]); // A's offline text is still queued
});

test('a malformed update is skipped and the offset still advances', async (t) => {
  const c = await setup(t);
  const code = c.store.createLink(c.sid, 'group');
  const [, validId] = c.fake.push([
    { update_id: null, message: { bogus: true } },
    c.message(`/start@${BOT} ${code}`),
  ]);
  const { events, cursor } = await c.hub.poll(c.sid, 0, 2000);
  assert.deepStrictEqual(events.map((e) => e.type), ['bound']);
  c.fake.push(c.message('after'));
  const next = await c.hub.poll(c.sid, cursor, 2000);
  assert.deepStrictEqual(next.events.map((e) => e.text), ['after']);
  assert.ok(c.fake.offsets.includes(validId + 1));
  assert.ok(c.logs.some((args) => /without update_id/.test(args[0])));
  await c.tg.idle();
  assert.deepStrictEqual(c.texts(), [ANNOUNCE]);
});

test('a mention of a different handle does not count', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  const other = `@${BOT}X`;
  await c.handle(c.message(`${other} hi`, { entities: [{ type: 'mention', offset: 0, length: other.length }] }));
  await c.handle(c.message(`hi ${other}`, { entities: [{ type: 'mention', offset: 3, length: other.length }] }));
  const events = (await c.events()).filter((e) => e.type === 'message');
  assert.deepStrictEqual(events.map((e) => [e.text, e.mentioned]), [[`${other} hi`, false], [`hi ${other}`, false]]);
  assert.deepStrictEqual(c.texts(), [ANNOUNCE]);
  assert.deepStrictEqual(c.fake.reactions, []);
});

test('a getUpdates that never answers times out and is retried with backoff', async (t) => {
  const c = await setup(t, { options: { getUpdatesTimeoutMs: 100, callTimeoutMs: 100 } });
  // The first long poll is already waiting; the next one hangs.
  c.fake.hang.add('getUpdates');
  c.fake.push({ message: { message_id: 1, date: 1700000000, chat: GROUP, from: BOB, text: 'wake the loop' } });
  const end = Date.now() + 3000;
  while (!c.logs.some((args) => /getUpdates failed, retrying/.test(args[0]) && /timed out/.test(args[1]))) {
    assert.ok(Date.now() < end, 'no timeout logged: ' + JSON.stringify(c.logs));
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(c.fake.hung.includes('getUpdates'));
  const started = Date.now();
  await c.tg.stop();
  assert.ok(Date.now() - started < 500, 'stop waited for the backoff');
});

test('sendMessage and reactions that never answer time out', async (t) => {
  const c = await setup(t, { options: { getUpdatesTimeoutMs: 5000, callTimeoutMs: 100 } });
  await c.bindGroup();
  await c.hub.poll(c.sid, 0, 0);
  c.fake.hang.add('sendMessage');
  c.fake.hang.add('setMessageReaction');
  const started = Date.now();
  assert.deepStrictEqual(await c.tg.send({ chatId: '-100', replyTo: 1, text: 'hello' }), { ok: false, messageIds: [] });
  await c.handle(c.mention(`@${BOT} hi`));
  assert.ok(Date.now() - started < 2000);
  assert.ok(c.logs.some((args) => args[0] === 'telegram send failed:' && /timed out/.test(args[1])));
  assert.ok(c.logs.some((args) => args[0] === 'telegram reaction failed:' && /timed out/.test(args[1])));
});

const IDLE_TEXT = "Ann's session isn't answering right now. Your question is saved and will be answered when it's back.";

test('a mention while nobody has waited for over 10 minutes is queued and the guest is told, once per chat per 10 minutes', async (t) => {
  const c = await setup(t);
  const groupB = { id: -200, type: 'group', title: 'B' };
  await c.bindGroup();
  await c.bindGroup(groupB);
  await c.hub.poll(c.sid, 0, 0, { idleSec: 601 });
  const first = c.mention(`@${BOT} anyone?`);
  await c.handle(first);
  assert.deepStrictEqual(c.texts(), [ANNOUNCE, ANNOUNCE, IDLE_TEXT]);
  assert.deepStrictEqual(c.fake.sent[2].reply_parameters, { message_id: first.message.message_id, allow_sending_without_reply: true });
  assert.deepStrictEqual(c.fake.reactions, []);
  // Within the window the same chat gets the eyes reaction; another chat gets the text.
  c.clock.t += 9 * 60 * 1000;
  await c.hub.poll(c.sid, 0, 0, { idleSec: 1141 }); // still polling, still nobody waiting
  const second = c.mention(`@${BOT} hello?`);
  await c.handle(second);
  await c.handle(c.mention(`@${BOT} and here?`, { chat: groupB }));
  assert.deepStrictEqual(c.texts(), [ANNOUNCE, ANNOUNCE, IDLE_TEXT, IDLE_TEXT]);
  assert.deepStrictEqual(c.fake.reactions.map((r) => r.message_id), [second.message.message_id]);
  c.clock.t += 60 * 1000;
  await c.hub.poll(c.sid, 0, 0, { idleSec: 1201 });
  await c.handle(c.mention(`@${BOT} still nobody?`));
  assert.deepStrictEqual(c.texts(), [ANNOUNCE, ANNOUNCE, IDLE_TEXT, IDLE_TEXT, IDLE_TEXT]);
  // Every question was published for the session as usual, none of them missed.
  const events = (await c.events()).filter((e) => e.type === 'message');
  assert.deepStrictEqual(events.map((e) => [e.text, e.mentioned, e.missed]), [
    ['anyone?', true, false],
    ['hello?', true, false],
    ['and here?', true, false],
    ['still nobody?', true, false],
  ]);
});

test('a mention with an idle time of 10 minutes or less gets the eyes reaction', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  await c.hub.poll(c.sid, 0, 0, { idleSec: 600 });
  await c.handle(c.mention(`@${BOT} hi`));
  assert.deepStrictEqual(c.texts(), [ANNOUNCE]);
  assert.strictEqual(c.fake.reactions.length, 1);
});

test('a reply cut off after some chunks reports a partial send; one with none posted fails', async (t) => {
  const c = await setup(t);
  c.fake.failSend = () => c.fake.sent.length >= 1;
  const partial = await c.tg.send({ chatId: '-100', replyTo: 42, text: 'a'.repeat(9000) });
  assert.strictEqual(c.fake.sent.length, 1);
  assert.deepStrictEqual(partial, { ok: true, partial: true, messageIds: [1000] });
  const none = await c.tg.send({ chatId: '-100', replyTo: 43, text: 'b'.repeat(9000) });
  assert.deepStrictEqual(none, { ok: false, messageIds: [] });
});

test('/connect in an unbound group posts a code; again within 15 minutes the same code', async (t) => {
  const c = await setup(t);
  c.fake.members.set('-100:1', 'administrator');
  await c.handle(c.message('/connect'));
  c.clock.t += 14 * 60 * 1000;
  await c.handle(c.message(`/connect@${BOT}`));
  const [first, second] = c.texts();
  const code = codeIn(first);
  assert.match(code, /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}$/);
  assert.deepStrictEqual(c.texts(), [CODE_TEXT(code), CODE_TEXT(code)]);
  assert.strictEqual(c.fake.sent[0].reply_parameters.message_id, 1);
  // Never published, and the session sees nothing.
  assert.deepStrictEqual(await c.events(), []);
  // Once taken, the next /connect gets a new code.
  assert.ok(c.claims.take(code.replace('-', '')).chat);
  // Within a minute of the last code reply the chat gets no further one.
  await c.handle(c.message('/connect'));
  assert.strictEqual(c.texts().length, 2);
  c.clock.t += 61 * 1000;
  await c.handle(c.message('/connect'));
  assert.notStrictEqual(codeIn(c.texts()[2]), code);
});

test('/connect addressed to another bot, or with words after it, gets no code', async (t) => {
  const c = await setup(t);
  await c.handle(c.message('/connect@OtherBot'));
  await c.handle(c.message('/connect now please'));
  assert.deepStrictEqual(c.texts(), []);
});

test('/connect in a direct chat says to use a group', async (t) => {
  const c = await setup(t);
  await c.handle(c.message('/connect', { chat: BOB_DM }));
  assert.deepStrictEqual(c.texts(), [CONNECT_IN_GROUP]);
});

test('/connect in a group bound to a live session says so; a deleted or blocked one differs', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  await c.handle(c.message('/connect'));
  assert.deepStrictEqual(c.texts(), [ANNOUNCE, ALREADY]);
  assert.deepStrictEqual((await c.events()).map((e) => e.type), ['bound']);
  // Blocked: no reply at all, like every other message.
  c.store.setBlocked(c.sid, true);
  await c.handle(c.message('/connect'));
  assert.deepStrictEqual(c.texts(), [ANNOUNCE, ALREADY]);
});

test('/connect in a group bound to a session that no longer exists posts a code', async (t) => {
  const c = await setup(t);
  c.fake.members.set('-100:1', 'creator');
  c.store.bind('telegram', '-100', 'gone', { kind: 'group', title: 'Team' });
  await c.handle(c.message('/connect'));
  assert.deepStrictEqual(c.texts(), [CODE_TEXT(codeIn(c.texts()[0]))]);
});

test('the bot added to a group posts the join text with a code, not as a reply', async (t) => {
  const c = await setup(t);
  await c.handle(c.member('left', 'member'));
  const code = codeIn(c.texts()[0]);
  assert.deepStrictEqual(c.texts(), [JOINED(code)]);
  assert.strictEqual(c.fake.sent[0].chat_id, '-100');
  assert.strictEqual(c.fake.sent[0].reply_parameters, undefined);
  // A mention afterwards repeats the same code.
  await c.handle(c.mention(`@${BOT} hi`));
  assert.strictEqual(c.texts()[1], NOT_CONNECTED(code));
});

test('join text also for administrator, kicked before, or no old status; never for a direct chat or a non-join', async (t) => {
  const c = await setup(t);
  await c.handle(c.member('kicked', 'administrator', { id: -201, type: 'group', title: 'A' }));
  await c.handle(c.member(null, 'member', { id: -202, type: 'supergroup', title: 'B' }));
  await c.handle(c.member('member', 'administrator', { id: -203, type: 'group', title: 'C' }));
  await c.handle(c.member('left', 'member', BOB_DM));
  await c.handle(c.member('left', 'member', { id: -300, type: 'channel', title: 'Ch' }));
  assert.deepStrictEqual(c.fake.sent.map((b) => b.chat_id), ['-201', '-202']);
});

test('adding through a startgroup link binds without the join text', async (t) => {
  const c = await setup(t, { options: { joinDelayMs: 30 } });
  const link = c.store.createLink(c.sid, 'group');
  await c.tg.handleUpdate(c.member('left', 'member'));
  await c.tg.handleUpdate(c.message(`/start@${BOT} ${link}`));
  await c.tg.idle();
  assert.deepStrictEqual(c.texts(), [ANNOUNCE]);
});

test('a code is dropped when the chat is bound by link', async (t) => {
  const c = await setup(t);
  c.fake.members.set('-100:1', 'administrator');
  await c.handle(c.message('/connect'));
  const code = codeIn(c.texts()[0]).replace('-', '');
  await c.bindGroup();
  assert.deepStrictEqual(c.claims.take(code), { error: 'unknown' });
});

test('a code is dropped when the bot leaves or is kicked, and a pending join is cancelled', async (t) => {
  const c = await setup(t);
  c.fake.members.set('-100:1', 'administrator');
  await c.handle(c.message('/connect'));
  const code = codeIn(c.texts()[0]).replace('-', '');
  await c.handle(c.member('member', 'left'));
  assert.deepStrictEqual(c.claims.take(code), { error: 'unknown' });

  const d = await setup(t, { options: { joinDelayMs: 30 } });
  await d.tg.handleUpdate(d.member('left', 'member'));
  await d.tg.handleUpdate(d.member('member', 'kicked'));
  await d.tg.idle();
  assert.deepStrictEqual(d.texts(), []);
});

test('stop cancels a pending join', async (t) => {
  const c = await setup(t, { options: { joinDelayMs: 30 } });
  await c.tg.handleUpdate(c.member('left', 'member'));
  await c.tg.stop();
  await new Promise((r) => setTimeout(r, 60));
  await c.tg.idle();
  assert.deepStrictEqual(c.texts(), []);
});

test('announce posts the connected text to the chat without a reply target', async (t) => {
  const c = await setup(t);
  const session = c.store.getSession(c.sid);
  c.tg.announce({ id: '-100', kind: 'group', title: 'Team' }, session);
  await c.tg.idle();
  assert.deepStrictEqual(c.texts(), [ANNOUNCE]);
  assert.strictEqual(c.fake.sent[0].reply_parameters, undefined);
});

// ---- who may get a code or disconnect ----------------------------------------

test('the user who added the bot is remembered; a promotion does not change it; leaving forgets it', async (t) => {
  const c = await setup(t);
  await c.handle(c.member('left', 'member'));
  assert.strictEqual(c.store.adderOf('telegram', '-100'), '1');
  await c.handle(c.member('member', 'administrator', GROUP, ANNA));
  assert.strictEqual(c.store.adderOf('telegram', '-100'), '1');
  await c.handle(c.member('administrator', 'left', GROUP, ANNA));
  assert.strictEqual(c.store.adderOf('telegram', '-100'), null);
  await c.handle(c.member('left', 'member', GROUP, ANNA));
  assert.strictEqual(c.store.adderOf('telegram', '-100'), '2');
});

test('the adder gets a code from /connect and a mention without an admin lookup', async (t) => {
  const c = await setup(t);
  await c.handle(c.member('left', 'member'));
  const code = codeIn(c.texts()[0]);
  await c.handle(c.message('/connect'));
  c.clock.t += 61 * 1000;
  await c.handle(c.mention(`@${BOT} hi`));
  assert.deepStrictEqual(c.texts(), [JOINED(code), CODE_TEXT(code), NOT_CONNECTED(code)]);
  assert.deepStrictEqual(c.fake.memberCalls, []);
});

test('an admin or the creator gets a code; a plain member gets the refusal and no code', async (t) => {
  const c = await setup(t);
  await c.handle(c.member('left', 'member', GROUP, CAROL));
  const code = codeIn(c.texts()[0]);
  c.fake.members.set('-100:1', 'administrator');
  c.fake.members.set('-100:3', 'member'); // not consulted: Carol added the bot
  await c.handle(c.message('/connect', { from: ANNA }));
  assert.deepStrictEqual(c.texts(), [JOINED(code), NO_CODE]);
  // A refusal does not use up the code reply: the admin still gets one.
  await c.handle(c.message('/connect', { from: BOB }));
  assert.deepStrictEqual(c.texts(), [JOINED(code), NO_CODE, CODE_TEXT(code)]);
  assert.deepStrictEqual(
    c.fake.memberCalls.map((b) => [String(b.chat_id), b.user_id]),
    [['-100', 2], ['-100', 1]],
  );
  c.fake.members.set('-100:1', 'creator');
  c.clock.t += 61 * 1000;
  await c.handle(c.mention(`@${BOT} hi`, { from: BOB }));
  assert.strictEqual(c.texts()[3], NOT_CONNECTED(code));
});

test('a plain member mentioning the unbound bot gets the refusal, at most once per chat per minute', async (t) => {
  const c = await setup(t);
  await c.handle(c.mention(`@${BOT} hello?`, { from: ANNA }));
  await c.handle(c.mention(`@${BOT} hello??`, { from: ANNA }));
  await c.handle(c.message('/connect', { from: CAROL }));
  assert.deepStrictEqual(c.texts(), [NO_CODE]);
  c.clock.t += 61 * 1000;
  await c.handle(c.message('/connect', { from: CAROL }));
  assert.deepStrictEqual(c.texts(), [NO_CODE, NO_CODE]);
  assert.strictEqual(c.texts().some((x) => /onetagai connect [A-Z0-9]{4}-/.test(x)), false);
});

test('a group the bot joined before adders were kept: admins only', async (t) => {
  const c = await setup(t);
  c.fake.members.set('-100:2', 'creator');
  await c.handle(c.message('/connect', { from: BOB }));
  await c.handle(c.message('/connect', { from: ANNA }));
  assert.strictEqual(c.texts()[0], NO_CODE);
  assert.strictEqual(c.texts()[1], CODE_TEXT(codeIn(c.texts()[1])));
});

test('admin lookups are cached for 60 seconds per chat and user, then asked again', async (t) => {
  const c = await setup(t);
  const t0 = c.clock.t;
  c.fake.members.set('-100:1', 'administrator');
  await c.handle(c.message('/connect'));
  await c.handle(c.mention(`@${BOT} hi`));
  assert.strictEqual(c.fake.memberCalls.length, 1);
  await c.handle(c.message('/connect', { chat: { id: -101, type: 'group', title: 'Other' } }));
  assert.strictEqual(c.fake.memberCalls.length, 2);
  // Demoted: the cached answer holds until it is 60 seconds old.
  c.fake.members.set('-100:1', 'member');
  c.clock.t = t0 + 59 * 1000;
  await c.handle(c.message('/connect', { from: BOB }));
  assert.strictEqual(c.fake.memberCalls.length, 2);
  // At 61 seconds the lookup happens again and sees the demotion.
  c.clock.t = t0 + 61 * 1000;
  await c.handle(c.message('/connect'));
  assert.strictEqual(c.fake.memberCalls.length, 3);
  assert.deepStrictEqual(c.fake.memberCalls[2], { chat_id: '-100', user_id: 1 });
  assert.strictEqual(c.texts().at(-1), NO_CODE);
});

test('a reply the throttles would suppress costs no admin lookup', async (t) => {
  const c = await setup(t);
  c.fake.members.set('-100:1', 'administrator');
  await c.handle(c.message('/connect', { from: ANNA })); // refusal: lookup 1
  await c.handle(c.message('/connect', { from: BOB })); // code: lookup 2
  await c.handle(c.message('/connect', { from: CAROL })); // both throttles used up
  await c.handle(c.mention(`@${BOT} hi`, { from: { id: 4, is_bot: false, first_name: 'Dan' } }));
  assert.strictEqual(c.fake.memberCalls.length, 2);
  assert.deepStrictEqual(c.texts(), [NO_CODE, CODE_TEXT(codeIn(c.texts()[1]))]);
});

test('a failed admin lookup: the adder still gets a code, others are refused, one log line without chat text', async (t) => {
  const c = await setup(t);
  await c.handle(c.member('left', 'member'));
  const code = codeIn(c.texts()[0]);
  c.fake.failMembers = true;
  await c.handle(c.mention(`@${BOT} secret words`, { from: ANNA })); // looked up, fails
  await c.handle(c.message('/connect', { from: BOB }));
  assert.deepStrictEqual(c.texts(), [JOINED(code), NO_CODE, CODE_TEXT(code)]);
  assert.strictEqual(c.fake.memberCalls.length, 1);
  const lines = c.logs.filter((l) => l.join(' ').includes('getChatMember'));
  assert.strictEqual(lines.length, 1);
  assert.match(lines[0].join(' '), /^telegram getChatMember failed: 400 /);
  assert.ok(!c.logs.some((l) => l.join(' ').includes('secret')));
});

test('a failed lookup is cached for 10 seconds only', async (t) => {
  const c = await setup(t);
  const t0 = c.clock.t;
  c.fake.failMembers = true;
  await c.handle(c.message('/connect', { from: ANNA }));
  assert.deepStrictEqual(c.texts(), [NO_CODE]);
  c.fake.failMembers = false;
  c.fake.members.set('-100:2', 'administrator');
  c.clock.t = t0 + 9 * 1000;
  await c.handle(c.message('/connect', { from: ANNA })); // cached failure, refusal throttled
  assert.strictEqual(c.fake.memberCalls.length, 1);
  c.clock.t = t0 + 11 * 1000;
  await c.handle(c.message('/connect', { from: ANNA }));
  assert.strictEqual(c.fake.memberCalls.length, 2);
  assert.deepStrictEqual(c.texts(), [NO_CODE, CODE_TEXT(codeIn(c.texts()[1]))]);
});

test('a lookup that never answers times out quickly and counts as failed; the adder is unaffected', async (t) => {
  const c = await setup(t, { options: { memberTimeoutMs: 50 } });
  await c.handle(c.member('left', 'member'));
  const code = codeIn(c.texts()[0]);
  c.fake.hang.add('getChatMember');
  await c.handle(c.message('/connect', { from: ANNA }));
  await c.handle(c.message('/connect', { from: BOB }));
  assert.deepStrictEqual(c.texts(), [JOINED(code), NO_CODE, CODE_TEXT(code)]);
  assert.deepStrictEqual(c.fake.hung, ['getChatMember']);
  const lines = c.logs.filter((l) => l.join(' ').includes('getChatMember'));
  assert.deepStrictEqual(lines.map((l) => l.join(' ')), ['telegram getChatMember timed out after 50 ms']);
});

test('stop is not held by a hanging admin lookup in the poll loop', async (t) => {
  const c = await setup(t, { options: { memberTimeoutMs: 60_000 } });
  c.fake.hang.add('getChatMember');
  c.fake.push(c.message('/connect', { from: ANNA }));
  for (let i = 0; i < 200 && !c.fake.hung.length; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepStrictEqual(c.fake.hung, ['getChatMember']);
  const t0 = Date.now();
  await c.tg.stop();
  assert.ok(Date.now() - t0 < 2000, 'stop waited for the lookup');
});

const ANON = { id: 1087968824, is_bot: true, first_name: 'Group', username: 'GroupAnonymousBot' };
const CHANNEL_POST = { id: 777000, is_bot: false, first_name: 'Telegram' };
const LINKED = { id: -500, type: 'channel', title: 'News' };

test('an admin posting anonymously gets a code and can disconnect, with no lookup; nothing is published', async (t) => {
  const c = await setup(t);
  const anon = { from: ANON, extra: { sender_chat: GROUP } };
  await c.handle(c.message('/connect', anon));
  const code = codeIn(c.texts()[0]);
  assert.deepStrictEqual(c.texts(), [CODE_TEXT(code)]);
  c.clock.t += 61 * 1000;
  await c.handle(c.mention(`@${BOT} hi`, anon));
  assert.deepStrictEqual(c.texts(), [CODE_TEXT(code), NOT_CONNECTED(code)]);
  await c.bindGroup();
  await c.handle(c.mention(`@${BOT} question`, anon)); // not published, as before
  await c.handle(c.message('/disconnect', anon));
  assert.strictEqual(c.texts().at(-1), DISCONNECTED_NEW);
  assert.strictEqual(c.store.bindingFor('telegram', '-100'), null);
  assert.deepStrictEqual((await c.events()).map((e) => e.type), ['unbound']);
  assert.deepStrictEqual(c.fake.memberCalls, []);
});

test('a post from a linked channel is refused without a lookup', async (t) => {
  const c = await setup(t);
  const post = { from: CHANNEL_POST, extra: { sender_chat: LINKED, is_automatic_forward: true } };
  await c.handle(c.message('/connect', post));
  assert.deepStrictEqual(c.texts(), [NO_CODE]);
  await c.bindGroup();
  c.clock.t += 61 * 1000;
  await c.handle(c.message('/disconnect', post));
  assert.deepStrictEqual(c.texts().slice(-1), [NO_DISCONNECT]);
  assert.ok(c.store.bindingFor('telegram', '-100'));
  // A bot claiming another chat as its sender is not an anonymous admin either.
  c.clock.t += 61 * 1000;
  await c.handle(c.message('/disconnect', { from: ANON, extra: { sender_chat: LINKED } }));
  assert.ok(c.store.bindingFor('telegram', '-100'));
  assert.deepStrictEqual(c.fake.memberCalls, []);
});

test('a supergroup migration moves the adder to the new chat id', async (t) => {
  const c = await setup(t);
  await c.handle(c.member('left', 'member'));
  const SUPER = { id: -1009, type: 'supergroup', title: 'Team' };
  const OLD = { id: -100, type: 'group', title: 'Team' };
  await c.handle(c.message(undefined, { chat: OLD, extra: { migrate_to_chat_id: -1009 } }));
  await c.handle(c.message(undefined, { chat: SUPER, extra: { migrate_from_chat_id: -100 } }));
  assert.strictEqual(c.store.adderOf('telegram', '-100'), null);
  assert.strictEqual(c.store.adderOf('telegram', '-1009'), '1');
  await c.handle(c.message('/connect', { chat: SUPER }));
  assert.strictEqual(c.texts().at(-1), CODE_TEXT(codeIn(c.texts().at(-1))));
  assert.deepStrictEqual(c.fake.memberCalls, []);
});

test('the new chat alone also moves the adder', async (t) => {
  const c = await setup(t);
  await c.handle(c.member('left', 'member'));
  await c.handle(c.message(undefined, { chat: { id: -1009, type: 'supergroup', title: 'Team' }, extra: { migrate_from_chat_id: -100 } }));
  assert.strictEqual(c.store.adderOf('telegram', '-1009'), '1');
  assert.strictEqual(c.store.adderOf('telegram', '-100'), null);
});

test('/disconnect by the adder unbinds like unlink, drops queued messages and codes, and says so', async (t) => {
  const c = await setup(t);
  await c.handle(c.member('left', 'member'));
  await c.bindGroup();
  await c.handle(c.message('queued'));
  await c.handle(c.message(`/disconnect@${BOT}`));
  assert.strictEqual(c.store.bindingFor('telegram', '-100'), null);
  assert.strictEqual(c.store.wasBound('telegram', '-100'), true);
  const events = await c.events();
  assert.deepStrictEqual(events.map((e) => e.type), ['unbound']);
  assert.deepStrictEqual(events[0].chat, { platform: 'telegram', id: '-100', kind: 'group', title: 'Team' });
  assert.deepStrictEqual(c.texts().slice(-1), [DISCONNECTED_NEW]);
  assert.strictEqual(c.fake.sent.at(-1).reply_parameters.message_id, 3);
  // Afterwards a mention gets the disconnected text and /connect a new code.
  await c.handle(c.mention(`@${BOT} there?`, { from: ANNA }));
  await c.handle(c.message('/connect'));
  const code = codeIn(c.texts().at(-1));
  assert.deepStrictEqual(c.texts().slice(-2), ['This chat was disconnected from its session.', CODE_TEXT(code)]);
  // A code that was live is dropped by /disconnect.
  c.store.bind('telegram', '-100', c.sid, { kind: 'group', title: 'Team' });
  await c.handle(c.message('/disconnect'));
  assert.deepStrictEqual(c.claims.take(code.replace('-', '')), { error: 'unknown' });
});

test('/disconnect by an admin works; by a plain member it is refused and the chat stays connected', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  await c.handle(c.message('/disconnect', { from: ANNA }));
  await c.handle(c.message('/disconnect', { from: ANNA })); // refusals are throttled per chat
  assert.deepStrictEqual(c.texts(), [ANNOUNCE, NO_DISCONNECT]);
  assert.ok(c.store.bindingFor('telegram', '-100'));
  c.fake.members.set('-100:1', 'administrator');
  await c.handle(c.message('/disconnect', { from: BOB }));
  assert.deepStrictEqual(c.texts(), [ANNOUNCE, NO_DISCONNECT, DISCONNECTED_NEW]);
  assert.strictEqual(c.store.bindingFor('telegram', '-100'), null);
  assert.deepStrictEqual((await c.events()).map((e) => e.type), ['unbound']);
});

test('/disconnect in an unbound group says so; addressed elsewhere it is ignored; never published', async (t) => {
  const c = await setup(t);
  await c.handle(c.message('/disconnect'));
  assert.deepStrictEqual(c.texts(), [NOT_BOUND]);
  await c.bindGroup();
  await c.handle(c.message('/disconnect@OtherBot'));
  c.clock.t += 61 * 1000;
  await c.handle(c.message('/disconnect', { from: ANNA }));
  assert.deepStrictEqual(c.texts(), [NOT_BOUND, ANNOUNCE, NO_DISCONNECT]);
  assert.ok(c.store.bindingFor('telegram', '-100'));
  assert.deepStrictEqual((await c.events()).map((e) => e.type), ['bound']);
});

test('/disconnect in a group of a blocked session gets no reply', async (t) => {
  const c = await setup(t);
  await c.handle(c.member('left', 'member'));
  await c.bindGroup();
  c.store.setBlocked(c.sid, true);
  const before = c.texts().length;
  await c.handle(c.message('/disconnect'));
  assert.strictEqual(c.texts().length, before);
  assert.ok(c.store.bindingFor('telegram', '-100'));
});

test('/disconnect in a direct chat ends that chat\'s connection; unbound it says so', async (t) => {
  const c = await setup(t);
  await c.handle(c.message('/disconnect', { chat: BOB_DM }));
  assert.deepStrictEqual(c.texts(), [NOT_BOUND]);
  const code = c.store.createLink(c.sid, 'dm');
  await c.handle(c.message(`/start ${code}`, { chat: BOB_DM }));
  await c.handle(c.message('/disconnect', { chat: BOB_DM }));
  assert.deepStrictEqual(c.texts(), [NOT_BOUND, GREET, DISCONNECTED_DM]);
  assert.strictEqual(c.store.bindingFor('telegram', '1'), null);
  assert.deepStrictEqual((await c.events()).map((e) => e.type), ['unbound']);
  assert.deepStrictEqual(c.fake.memberCalls, []);
});

// ---- language ------------------------------------------------------------------

const { textsFor } = require('../lib/relay/texts');
const ZH = textsFor('zh-Hans').TEXT;

test('/help and the connect code follow the sender\'s language_code', async (t) => {
  const c = await setup(t);
  const as = (code) => ({ ...BOB, language_code: code });
  await c.handle(c.message('/help', { chat: BOB_DM, from: as('zh-hans') }));
  await c.handle(c.message('/help', { chat: BOB_DM, from: as('zh-TW') }));
  await c.handle(c.message('/help', { chat: BOB_DM, from: as('de') }));
  assert.deepStrictEqual(c.texts(), [ZH.help(BOT), ZH.help(BOT), HELP_TEXT]);

  c.fake.members.set('-100:1', 'administrator');
  await c.handle(c.message('/connect', { from: as('zh-hans') }));
  const code = codeIn(c.texts()[3]);
  assert.strictEqual(c.texts()[3], ZH.connectCode(code, BOT));
  c.clock.t += 61 * 1000;
  await c.handle(c.message('/connect', { from: as('zh-TW') }));
  assert.strictEqual(c.texts()[4], ZH.connectCode(code, BOT));
  c.clock.t += 61 * 1000;
  await c.handle(c.message('/connect', { from: as('de') }));
  assert.strictEqual(c.texts()[5], CODE_TEXT(code));
});

test('the join text uses the language of the person who added the bot, and the chat remembers it', async (t) => {
  const c = await setup(t);
  await c.handle(c.member('left', 'member', GROUP, { ...BOB, language_code: 'zh-hant' }));
  const code = codeIn(c.texts()[0]);
  assert.deepStrictEqual(c.texts(), [ZH.joined(code, BOT)]);
  assert.strictEqual(c.store.chatLang('telegram', '-100'), 'zh-Hans');
  // The announce after a claim has no person behind it: the chat's language.
  c.tg.announce({ id: '-100', kind: 'group', title: 'Team' }, c.store.getSession(c.sid));
  await c.tg.idle();
  assert.strictEqual(c.texts()[1], ZH.announce({ owner: 'Ann', title: 'billing bug' }, BOT));
});

test('announce uses the language remembered from the last code text; an unknown chat gets English', async (t) => {
  const c = await setup(t);
  await c.handle(c.member('left', 'member'));
  await c.handle(c.mention(`@${BOT} hi`, { from: { ...BOB, language_code: 'zh-CN' } }));
  assert.strictEqual(c.texts()[1], ZH.notConnected(codeIn(c.texts()[1]), BOT));
  assert.strictEqual(c.store.chatLang('telegram', '-100'), 'zh-Hans');
  const session = c.store.getSession(c.sid);
  c.tg.announce({ id: '-100', kind: 'group', title: 'Team' }, session);
  c.tg.announce({ id: '-555', kind: 'group', title: 'Other' }, session);
  await c.tg.idle();
  const byChat = Object.fromEntries(c.fake.sent.slice(2).map((m) => [m.chat_id, m.text]));
  assert.deepStrictEqual(byChat, { '-100': ZH.announce(session, BOT), '-555': ANNOUNCE });
  // Leaving forgets it.
  await c.handle(c.member('member', 'left'));
  assert.strictEqual(c.store.chatLang('telegram', '-100'), 'en');
});

test('a supergroup migration moves the chat language', async (t) => {
  const c = await setup(t);
  await c.handle(c.member('left', 'member', GROUP, { ...BOB, language_code: 'zh' }));
  await c.handle(c.message(undefined, { chat: { id: -1009, type: 'supergroup', title: 'Team' }, extra: { migrate_from_chat_id: -100 } }));
  assert.strictEqual(c.store.chatLang('telegram', '-100'), 'en');
  assert.strictEqual(c.store.chatLang('telegram', '-1009'), 'zh-Hans');
});

test('replies to a person in a bound chat use that person\'s language', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  await c.handle(c.mention(`@${BOT} hi`, { from: { ...ANNA, language_code: 'zh-tw' } }));
  const session = c.store.getSession(c.sid);
  assert.strictEqual(c.texts()[1], ZH.offline(session));
});

test('an adder without language_code keeps the chat\'s stored language for the join text', async (t) => {
  const c = await setup(t);
  c.store.setChatLang('telegram', '-100', 'zh-Hans');
  await c.handle(c.member('left', 'member'));
  const code = codeIn(c.texts()[0]);
  assert.deepStrictEqual(c.texts(), [ZH.joined(code, BOT)]);
  assert.strictEqual(c.store.chatLang('telegram', '-100'), 'zh-Hans');
});

test('a sender without language_code gets the chat\'s stored language', async (t) => {
  const c = await setup(t);
  await c.handle(c.member('left', 'member'));
  c.store.setChatLang('telegram', '-100', 'zh-Hans');
  c.clock.t += 61 * 1000;
  await c.handle(c.message('/connect'));
  const text = c.texts()[1];
  assert.strictEqual(text, ZH.connectCode(codeIn(text), BOT));
  // In a direct chat nothing is stored: English.
  await c.handle(c.message('/help', { chat: BOB_DM }));
  assert.strictEqual(c.texts()[2], HELP_TEXT);
});

// A fetch that makes the first sendMessage calls fail as `failures` says
// ('refused': the connection could not be made; 'broken': it broke after the
// request went out; a number: that HTTP status), then passes calls through.
function flakySend(failures, method = 'sendMessage') {
  const f = async (url, init) => {
    if (String(url).endsWith(`/${method}`) && failures.length) {
      const how = failures.shift();
      f.failed++;
      if (how === 'refused') {
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
      }
      if (how === 'broken') {
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) });
      }
      if (how < 500) {
        return Response.json({ ok: false, error_code: how, description: 'Bad Request: chat not found' }, { status: how });
      }
      return new Response('<html>Bad Gateway</html>', { status: how, headers: { 'content-type': 'text/html' } });
    }
    return globalThis.fetch(url, init);
  };
  f.failed = 0;
  return f;
}

async function retrySetup(t, failures, method) {
  const slept = [];
  const fetch = flakySend(failures, method);
  const c = await setup(t, { options: { fetch, sleep: async (ms) => slept.push(ms) } });
  const retryLogs = () => c.logs.map((a) => a.join(' ')).filter((l) => /retrying in|gave up/.test(l));
  return { c, fetch, slept, retryLogs };
}

test('a send whose connection could not be made is sent again and delivered once', async (t) => {
  const { c, slept, retryLogs } = await retrySetup(t, ['refused']);
  const result = await c.tg.send({ chatId: '-100', replyTo: 42, text: 'hello' });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(c.fake.sent.length, 1);
  assert.strictEqual(c.fake.sent[0].text, 'hello');
  assert.deepStrictEqual(slept, [300]);
  assert.deepStrictEqual(retryLogs(), ['telegram sendMessage failed (fetch failed (ECONNREFUSED)), retrying in 300 ms']);
});

test('a send that gets a 5xx twice is sent a third time after 300 ms and 1 s', async (t) => {
  const { c, slept } = await retrySetup(t, [502, 503]);
  const result = await c.tg.send({ chatId: '-100', text: 'hello' });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(c.fake.sent.length, 1);
  assert.deepStrictEqual(slept, [300, 1000]);
});

test('a send gives up after 3 attempts and fails as before', async (t) => {
  const { c, fetch, slept, retryLogs } = await retrySetup(t, ['refused', 500, 'refused']);
  assert.deepStrictEqual(await c.tg.send({ chatId: '-100', text: 'hello' }), { ok: false, messageIds: [] });
  assert.strictEqual(fetch.failed, 3);
  assert.strictEqual(c.fake.sent.length, 0);
  assert.deepStrictEqual(slept, [300, 1000]);
  assert.strictEqual(retryLogs().at(-1), 'telegram sendMessage gave up after 3 attempts');
  assert.deepStrictEqual(c.logs.at(-1), ['telegram send failed:', 'fetch failed (ECONNREFUSED)']);
});

test('a send is not retried after a 4xx or a connection that broke once the request was out', async (t) => {
  const { c, fetch, slept } = await retrySetup(t, ['broken', 400]);
  assert.deepStrictEqual(await c.tg.send({ chatId: '-100', text: 'a' }), { ok: false, messageIds: [] });
  assert.deepStrictEqual(c.logs.at(-1), ['telegram send failed:', 'fetch failed (UND_ERR_SOCKET)']);
  assert.deepStrictEqual(await c.tg.send({ chatId: '-100', text: 'b' }), { ok: false, messageIds: [] });
  assert.deepStrictEqual(c.logs.at(-1), ['telegram send failed:', 'telegram sendMessage failed: 400 Bad Request: chat not found']);
  c.fake.failSend = () => true; // HTTP 200 with ok: false, error_code 429
  assert.deepStrictEqual(await c.tg.send({ chatId: '-100', text: 'c' }), { ok: false, messageIds: [] });
  assert.strictEqual(fetch.failed, 2);
  assert.deepStrictEqual(slept, []);
  assert.strictEqual(c.fake.sent.length, 0);
});

test('a reaction is not retried after a 5xx or a refused connection', async (t) => {
  const { c, fetch, slept } = await retrySetup(t, ['refused', 502], 'setMessageReaction');
  await c.bindGroup();
  await c.hub.poll(c.sid, 0, 0, { idleSec: 600 });
  await c.handle(c.mention(`@${BOT} one`));
  await c.handle(c.mention(`@${BOT} two`));
  await c.tg.idle();
  assert.strictEqual(fetch.failed, 2);
  assert.strictEqual(c.fake.reactions.length, 0);
  assert.deepStrictEqual(slept, []);
});

test('a send is not tried again once the relay is stopping', async (t) => {
  const fetch = flakySend([503, 503, 503]);
  const c = await setup(t, { options: { fetch, sleep: () => new Promise(() => {}) } });
  const pending = c.tg.send({ chatId: '-100', text: 'hello' });
  while (!c.logs.some((a) => /retrying in/.test(a.join(' ')))) await new Promise((r) => setTimeout(r, 5));
  await c.tg.stop();
  assert.deepStrictEqual(await pending, { ok: false, messageIds: [] });
  assert.strictEqual(fetch.failed, 1);
  assert.ok(c.logs.some((a) => a.join(' ') === 'telegram sendMessage gave up after 1 attempts: stopping'));
});

// ---- overheard messages --------------------------------------------------------

const MENTIONS_ONLY = `Mentions only: the session answers here only when someone mentions me or replies to me. To have it answer whenever a message is meant for it, send /mentions@${BOT}`;
const LISTENING = `Listening: the session looks at every message here and answers when one is meant for it. Mentioning me always works. For mentions only, send /mentions@${BOT}`;
const NO_MENTIONS = 'Only the person who added me or a group admin can change this.';

test('unmentioned messages reach a capable session as one overheard event after the quiet window', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  await c.listen();
  await c.handle(c.message('anyone know why the build fails?'));
  c.timers.advance(1000);
  await c.handle(c.message('the CI one', { from: ANNA }));
  c.timers.advance(3999);
  assert.deepStrictEqual(await c.overheard(), []);
  c.timers.advance(1);
  const [ev] = await c.overheard();
  assert.deepStrictEqual(ev.messageIds, [2, 3]);
  assert.strictEqual(ev.messageId, 3);
  assert.deepStrictEqual(ev.chat, { platform: 'telegram', id: '-100', kind: 'group', title: 'Team' });
  // Both stay context as before; no reaction, no bot text.
  const msgs = (await c.events(c.sid, { overheard: true })).filter((e) => e.type === 'message');
  assert.deepStrictEqual(msgs.map((e) => [e.text, e.mentioned]), [['anyone know why the build fails?', false], ['the CI one', false]]);
  assert.deepStrictEqual(c.texts(), [ANNOUNCE]);
  assert.deepStrictEqual(c.fake.reactions, []);
});

test('a mention during the window is a question at once and absorbs the held messages', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  await c.listen();
  await c.handle(c.message('build is red'));
  await c.handle(c.mention(`@${BOT} why?`, { from: ANNA }));
  const evs = await c.events(c.sid, { overheard: true });
  const q = evs.find((e) => e.type === 'message' && e.mentioned);
  assert.strictEqual(q.text, 'why?');
  c.timers.advance(20000);
  assert.deepStrictEqual(await c.overheard(), []);
});

test('an old CLI, an offline session or an idle agent get no overheard event, and no bot text is sent', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  await c.events(); // an old CLI polls without the flag
  await c.handle(c.message('hello'));
  c.timers.advance(30000);
  assert.deepStrictEqual((await c.events()).filter((e) => e.type === 'overheard'), []);
  // Offline: the last poll is long ago.
  await c.listen();
  c.clock.t += 60_000;
  await c.handle(c.message('anyone?'));
  c.timers.advance(30000);
  // An agent that has not waited for a while.
  await c.hub.poll(c.sid, 0, 0, { overheard: true, idleSec: 300 });
  await c.handle(c.message('still nobody?'));
  c.timers.advance(30000);
  assert.deepStrictEqual(await c.overheard(), []);
  assert.deepStrictEqual(c.texts(), [ANNOUNCE]);
});

test('bots, the bot itself, service messages, anonymous admins, commands and direct chats are never overheard', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  await c.listen();
  await c.handle(c.message('beep', { from: { id: 50, is_bot: true, first_name: 'Other' } }));
  await c.handle(c.message('me', { from: { id: 999, is_bot: true, username: BOT } }));
  await c.handle(c.message(undefined, { extra: { new_chat_members: [ANNA] } }));
  await c.handle(c.message('anon', { from: { id: 1087968824, is_bot: true, first_name: 'Group' }, extra: { sender_chat: GROUP } }));
  await c.handle(c.message('/stats@OtherBot'));
  await c.handle({ update_id: 1, edited_message: { message_id: 1, chat: GROUP, from: BOB, date: 1, text: 'edited' } });
  // A direct chat: every message is a question already.
  const code = c.store.createLink(c.sid, 'dm');
  await c.handle(c.message(`/start ${code}`, { chat: BOB_DM }));
  await c.handle(c.message('hi', { chat: BOB_DM }));
  // A linked channel's post, forwarded into the group by Telegram.
  const TG = { id: 777000, is_bot: false, first_name: 'Telegram' };
  await c.handle(c.message('channel post', { from: TG, extra: { is_automatic_forward: true, sender_chat: { id: -1009, type: 'channel', title: 'News' } } }));
  await c.handle(c.message('channel post 2', { from: TG }));
  // An ordinary message is offered, and only it.
  await c.listen();
  const plain = c.message('an ordinary message');
  await c.handle(plain);
  c.timers.advance(30000);
  assert.deepStrictEqual((await c.overheard()).map((e) => e.messageIds), [[plain.message.message_id]]);
});

test('switching to mentions only drops what is held and tells the CLI', async (t) => {
  const c = await setup(t);
  await c.handle(c.member('left', 'member')); // Bob added the bot
  await c.bindGroup();
  await c.listen();
  await c.handle(c.message('held for a moment'));
  await c.handle(c.message('/mentions'));
  c.timers.advance(30000);
  const evs = await c.events(c.sid, { overheard: true });
  assert.deepStrictEqual(evs.filter((e) => e.type === 'overheard'), []);
  assert.strictEqual(evs.filter((e) => e.type === 'overheard_off').length, 1);
});

test('/mentions toggles mentions only for the adder or an admin; others are refused', async (t) => {
  const c = await setup(t);
  await c.handle(c.member('left', 'member')); // Bob added the bot
  await c.bindGroup();
  await c.handle(c.message('/mentions', { from: ANNA }));
  assert.deepStrictEqual(c.texts().slice(-1), [NO_MENTIONS]);
  assert.strictEqual(c.store.mentionsOnly('telegram', '-100'), false);
  await c.handle(c.message(`/mentions@${BOT}`));
  assert.deepStrictEqual(c.texts().slice(-1), [MENTIONS_ONLY]);
  assert.strictEqual(c.store.mentionsOnly('telegram', '-100'), true);
  // Mentions only: messages stay context, nothing is overheard.
  await c.listen();
  await c.handle(c.message('just chatting'));
  c.timers.advance(30000);
  assert.deepStrictEqual(await c.overheard(), []);
  // An admin switches it back (once Anna's cached lookup has expired).
  c.clock.t += 61_000;
  c.fake.members.set('-100:2', 'administrator');
  await c.handle(c.message('/mentions', { from: ANNA }));
  assert.deepStrictEqual(c.texts().slice(-1), [LISTENING]);
  assert.strictEqual(c.store.mentionsOnly('telegram', '-100'), false);
  await c.listen();
  await c.handle(c.message('now listening'));
  c.timers.advance(4000);
  assert.strictEqual((await c.overheard()).length, 1);
  // Never published; addressed to another bot it is ignored.
  await c.handle(c.message('/mentions@OtherBot'));
  const texts = (await c.events(c.sid, { overheard: true })).filter((e) => e.type === 'message').map((e) => e.text);
  assert.ok(!texts.some((x) => x.startsWith('/mentions')));
  assert.strictEqual(c.store.mentionsOnly('telegram', '-100'), false);
});

test('/mentions in an unconnected group says so; zh-Hans users get Chinese', async (t) => {
  const c = await setup(t);
  await c.handle(c.message('/mentions'));
  assert.deepStrictEqual(c.texts(), [NOT_BOUND]);
  await c.bindGroup();
  await c.handle(c.member('left', 'member'));
  const ZH_BOB = { ...BOB, language_code: 'zh-hans' };
  await c.handle(c.message('/mentions', { from: ZH_BOB }));
  const { textsFor } = require('../lib/relay/texts');
  assert.strictEqual(c.texts().at(-1), textsFor('zh-Hans').TEXT.mentionsOnly(`/mentions@${BOT}`));
});

test('overheard events are rate limited per chat, and a reply to one answers its last message', async (t) => {
  const c = await setup(t);
  await c.bindGroup();
  const poll = async (cursor) => c.hub.poll(c.sid, cursor, 0, { overheard: true });
  let r = await poll(0);
  await c.handle(c.message('one'));
  c.timers.advance(4000);
  r = await poll(r.cursor);
  assert.deepStrictEqual(r.events.filter((e) => e.type === 'overheard').map((e) => e.messageIds), [[2]]);
  await c.handle(c.message('two'));
  c.timers.advance(4000);
  r = await poll(r.cursor);
  assert.deepStrictEqual(r.events.filter((e) => e.type === 'overheard'), []);
  c.timers.advance(15999);
  r = await poll(r.cursor);
  assert.deepStrictEqual(r.events.filter((e) => e.type === 'overheard'), []);
  c.timers.advance(1); // 20 s after the first event
  r = await poll(r.cursor);
  const evs = r.events.filter((e) => e.type === 'overheard');
  assert.deepStrictEqual(evs.map((e) => e.messageIds), [[3]]);
  const res = await c.tg.send({ chatId: '-100', replyTo: evs[0].messageId, text: 'answer' });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(c.fake.sent.at(-1).reply_parameters.message_id, 3);
});
