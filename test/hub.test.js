'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createHub } = require('../lib/relay/hub');

function chat(id, platform = 'telegram') {
  return { platform, id, kind: 'group', title: 'Chat ' + id };
}

function msg(chatId, text) {
  return {
    type: 'message',
    chat: chat(chatId),
    from: { id: 1, name: 'Ann' },
    text,
    messageId: 1,
    replyTo: null,
    mentioned: false,
    missed: false,
    ts: 0,
  };
}

test('poll returns queued events and advances the cursor', async () => {
  const hub = createHub();
  const s1 = hub.publish('s', msg(1, 'a'));
  const s2 = hub.publish('s', msg(1, 'b'));
  assert.ok(s1 > 0);
  assert.ok(s2 > s1);
  const r = await hub.poll('s', 0, 20);
  assert.deepStrictEqual(r.events.map((e) => e.text), ['a', 'b']);
  assert.deepStrictEqual(r.events.map((e) => e.seq), [s1, s2]);
  assert.strictEqual(r.cursor, s2);
});

test('poll waits and resolves when an event is published', async () => {
  const hub = createHub();
  const p = hub.poll('s', 0, 1000);
  setTimeout(() => hub.publish('s', msg(1, 'late')), 10);
  const start = Date.now();
  const r = await p;
  assert.ok(Date.now() - start < 500);
  assert.deepStrictEqual(r.events.map((e) => e.text), ['late']);
  assert.strictEqual(r.cursor, r.events[0].seq);
});

test('poll times out with an empty list', async () => {
  const hub = createHub();
  const r = await hub.poll('s', 0, 20);
  assert.deepStrictEqual(r, { events: [], cursor: 0 });
});

test('acknowledged events are not returned again', async () => {
  const hub = createHub();
  hub.publish('s', msg(1, 'a'));
  const r1 = await hub.poll('s', 0, 20);
  const b = hub.publish('s', msg(1, 'b'));
  const r2 = await hub.poll('s', r1.cursor, 20);
  assert.deepStrictEqual(r2.events.map((e) => e.text), ['b']);
  assert.strictEqual(r2.cursor, b);
  const r3 = await hub.poll('s', r2.cursor, 20);
  assert.deepStrictEqual(r3, { events: [], cursor: b });
});

test('a chat keeps only the last 50 unacknowledged messages', async () => {
  const hub = createHub();
  for (let i = 1; i <= 60; i++) hub.publish('s', msg(1, 'm' + i));
  hub.publish('s', { type: 'status', chat: chat(1) });
  const r = await hub.poll('s', 0, 20);
  const messages = r.events.filter((e) => e.type === 'message');
  assert.strictEqual(messages.length, 50);
  assert.strictEqual(messages[0].text, 'm11');
  assert.strictEqual(messages[49].text, 'm60');
  assert.strictEqual(r.events.filter((e) => e.type === 'status').length, 1);
});

test('two chats do not evict each other', async () => {
  const hub = createHub();
  for (let i = 1; i <= 50; i++) hub.publish('s', msg(1, 'a' + i));
  for (let i = 1; i <= 50; i++) hub.publish('s', msg(2, 'b' + i));
  const r = await hub.poll('s', 0, 20);
  assert.strictEqual(r.events.filter((e) => e.chat.id === 1).length, 50);
  assert.strictEqual(r.events.filter((e) => e.chat.id === 2).length, 50);
});

test('isOnline is true within 40s of a poll and false after', async () => {
  let t = 1000;
  const hub = createHub({ now: () => t });
  assert.strictEqual(hub.isOnline('s'), false);
  await hub.poll('s', 0, 1);
  t += 39999;
  assert.strictEqual(hub.isOnline('s'), true);
  t += 2;
  assert.strictEqual(hub.isOnline('s'), false);
  assert.strictEqual(hub.isOnline('other'), false);
});

test('drop removes only that chat\'s events', async () => {
  const hub = createHub();
  hub.publish('s', msg(1, 'a'));
  hub.publish('s', msg(2, 'b'));
  hub.publish('s', { type: 'message', chat: chat(1, 'other'), text: 'c' });
  hub.drop('s', 'telegram', 1);
  const r = await hub.poll('s', 0, 20);
  assert.deepStrictEqual(r.events.map((e) => e.text), ['b', 'c']);
});

test('a second waiting poll replaces the first', async () => {
  const hub = createHub();
  const first = hub.poll('s', 0, 60000);
  const start = Date.now();
  const second = hub.poll('s', 0, 1000);
  const r1 = await first;
  assert.ok(Date.now() - start < 500, 'first poll should resolve promptly');
  assert.deepStrictEqual(r1, { events: [], cursor: 0 });
  const x = hub.publish('s', msg(1, 'x'));
  const r2 = await second;
  assert.deepStrictEqual(r2.events.map((e) => e.text), ['x']);
  assert.strictEqual(r2.cursor, x);
});

test('a cursor ahead of the hub does not drop new events', async () => {
  const hub = createHub();
  hub.publish('s', msg(1, 'a'));
  const b = hub.publish('s', msg(1, 'b'));
  const r = await hub.poll('s', b + 500, 20);
  assert.deepStrictEqual(r.events.map((e) => e.text), ['a', 'b']);
  assert.strictEqual(r.cursor, b);
});

test('a missing cursor is treated as 0', async () => {
  const hub = createHub();
  const a = hub.publish('s', msg(1, 'a'));
  const r1 = await hub.poll('s', undefined, 20);
  assert.deepStrictEqual(r1.events.map((e) => e.text), ['a']);
  assert.strictEqual(r1.cursor, a);
  const r2 = await hub.poll('s', 'abc', 20);
  assert.deepStrictEqual(r2.events.map((e) => e.text), ['a']);
});

test('a session with a waiting poll is online even past the window', async () => {
  let t = 1000;
  const hub = createHub({ now: () => t });
  const p = hub.poll('s', 0, 50);
  t += 100000;
  assert.strictEqual(hub.isOnline('s'), true);
  await p;
  assert.strictEqual(hub.isOnline('s'), false);
});

test('a cursor from before a restart does not drop new events', async () => {
  let t = 1_700_000_000_000;
  const before = createHub({ now: () => t });
  for (const text of ['x', 'y', 'z']) before.publish('s', msg(1, text));
  const { cursor } = await before.poll('s', 0, 20);
  t += 5000; // the relay restarts
  const after = createHub({ now: () => t });
  const seqs = ['a', 'b', 'c', 'd', 'e'].map((text) => after.publish('s', msg(1, text)));
  assert.ok(seqs.every((seq) => seq > cursor));
  const r = await after.poll('s', cursor, 20);
  assert.deepStrictEqual(r.events.map((e) => e.text), ['a', 'b', 'c', 'd', 'e']);
  assert.strictEqual(r.cursor, seqs[4]);
});

test('seq keeps increasing per session', async () => {
  const hub = createHub({ now: () => 0 });
  const seqs = [hub.publish('s', msg(1, 'a')), hub.publish('s', msg(1, 'b')), hub.publish('t', msg(1, 'c'))];
  assert.ok(seqs[0] > 0, 'seq 0 would be swallowed by cursor 0');
  assert.ok(seqs[1] > seqs[0]);
  const r = await hub.poll('s', 0, 20);
  assert.deepStrictEqual(r.events.map((e) => e.text), ['a', 'b']);
});

test('every session counts as online during the boot grace period', async () => {
  let t = 1000;
  const hub = createHub({ now: () => t, bootGraceMs: 40000 });
  assert.strictEqual(hub.isOnline('never-polled'), true);
  hub.publish('s', msg(1, 'queued during boot'));
  t += 39999;
  assert.strictEqual(hub.isOnline('never-polled'), true);
  t += 1;
  assert.strictEqual(hub.isOnline('never-polled'), false);
  const r = await hub.poll('s', 0, 20);
  assert.deepStrictEqual(r.events.map((e) => e.text), ['queued during boot']);
  // Without a grace period nothing changes.
  assert.strictEqual(createHub({ now: () => 1000 }).isOnline('s'), false);
});

test('the idle time reported by the latest poll is kept per session', async () => {
  const hub = createHub();
  assert.strictEqual(hub.idleFor('unknown'), 0);
  await hub.poll('s', 0, 1, { idleSec: 700 });
  await hub.poll('t', 0, 1);
  assert.strictEqual(hub.idleFor('s'), 700);
  assert.strictEqual(hub.idleFor('t'), 0);
  await hub.poll('s', 0, 1, { idleSec: 0 });
  assert.strictEqual(hub.idleFor('s'), 0);
});

// ---- overheard messages -------------------------------------------------------

const { createFakeTimers } = require('./fake-timers');

function overheardHub(options = {}) {
  const clock = { t: 1_000_000 };
  const timers = createFakeTimers(clock);
  const hub = createHub({ now: () => clock.t, setTimer: timers.setTimer, clearTimer: timers.clearTimer, ...options });
  return { clock, timers, hub };
}

// A capable session that is polling (held open) with its agent waiting.
function listen(hub, sid = 's', { overheard = true, idleSec = 0 } = {}) {
  hub.poll(sid, 0, 60_000, { overheard, idleSec });
}

const overheardOf = (hub, sid = 's') =>
  hub.poll(sid, 0, 0, { overheard: true }).then((r) => r.events.filter((e) => e.type === 'overheard'));

test('overheard messages are held for the quiet window, then published as one event in order', async () => {
  const { hub, timers } = overheardHub();
  listen(hub);
  assert.strictEqual(hub.overhear('s', chat(1), 11), true);
  timers.advance(2000);
  hub.overhear('s', chat(1), 12);
  timers.advance(3999);
  assert.deepStrictEqual(await overheardOf(hub), []);
  listen(hub);
  timers.advance(1);
  const [ev] = await overheardOf(hub);
  assert.deepStrictEqual(ev.messageIds, [11, 12]);
  assert.strictEqual(ev.messageId, 12);
  assert.deepStrictEqual(ev.chat, chat(1));
});

test('a busy chat is released after the longest hold', async () => {
  const { hub, timers } = overheardHub();
  listen(hub);
  for (let i = 0; i < 6; i++) {
    hub.overhear('s', chat(1), i);
    timers.advance(3000);
  }
  // 18 s after the first: released at 15 s with the first five.
  const [ev] = await overheardOf(hub);
  assert.deepStrictEqual(ev.messageIds, [0, 1, 2, 3, 4]);
});

test('at most one overheard event per chat per 20 s', async () => {
  const { hub, timers, clock } = overheardHub();
  listen(hub);
  hub.overhear('s', chat(1), 1);
  timers.advance(4000);
  const first = await hub.poll('s', 0, 0, { overheard: true });
  const at = clock.t;
  listen(hub, 's');
  hub.overhear('s', chat(1), 2);
  timers.advance(4000);
  let r = await hub.poll('s', first.cursor, 0, { overheard: true });
  assert.deepStrictEqual(r.events, []);
  timers.advance(at + 20000 - clock.t - 1);
  r = await hub.poll('s', first.cursor, 0, { overheard: true });
  assert.deepStrictEqual(r.events, []);
  timers.advance(1);
  r = await hub.poll('s', first.cursor, 0, { overheard: true });
  assert.deepStrictEqual(r.events.map((e) => e.messageIds), [[2]]);
});

test('held ids per chat are capped, the oldest dropped', async () => {
  const { hub, timers } = overheardHub();
  listen(hub);
  for (let i = 0; i < 25; i++) hub.overhear('s', chat(1), i);
  timers.advance(4000);
  const [ev] = await overheardOf(hub);
  assert.strictEqual(ev.messageIds.length, 20);
  assert.strictEqual(ev.messageIds[0], 5);
});

test('a mention drops what is held for its chat, not for others', async () => {
  const { hub, timers } = overheardHub();
  listen(hub);
  hub.overhear('s', chat(1), 1);
  hub.overhear('s', chat(2), 2);
  hub.publish('s', { ...msg(1, 'hey bot'), mentioned: true, messageId: 3 });
  timers.advance(5000);
  const evs = await overheardOf(hub);
  assert.deepStrictEqual(evs.map((e) => e.chat.id), [2]);
});

test('a mention removes an overheard event for its chat not yet picked up', async () => {
  const { hub, timers } = overheardHub();
  listen(hub);
  hub.overhear('s', chat(1), 1);
  timers.advance(4000); // published; nobody polled since
  hub.publish('s', { ...msg(1, 'hey bot'), mentioned: true, messageId: 3 });
  const r = await hub.poll('s', 0, 0, { overheard: true });
  assert.deepStrictEqual(r.events.map((e) => e.type), ['message']);
});

test('an old poller never gets overheard events', async () => {
  const { hub, timers } = overheardHub();
  listen(hub, 's', { overheard: false });
  assert.strictEqual(hub.overhear('s', chat(1), 1), false);
  timers.advance(30000);
  const r = await hub.poll('s', 0, 0);
  assert.deepStrictEqual(r.events, []);
  assert.strictEqual(timers.pending(), 0);
});

test('an offline session, an unknown one, or one whose agent stopped waiting gets nothing', async () => {
  const { hub, timers, clock } = overheardHub();
  assert.strictEqual(hub.overhear('nobody', chat(1), 1), false);
  await hub.poll('s', 0, 0, { overheard: true });
  clock.t += 41_000; // offline
  assert.strictEqual(hub.overhear('s', chat(1), 1), false);
  await hub.poll('s', 0, 0, { overheard: true, idleSec: 120 });
  assert.strictEqual(hub.overhear('s', chat(1), 1), false);
  assert.strictEqual(timers.pending(), 0);
});

test('a session that went away during the window gets nothing', async () => {
  const { hub, timers, clock } = overheardHub();
  await hub.poll('s', 0, 0, { overheard: true });
  hub.overhear('s', chat(1), 1);
  clock.t += 41_000;
  timers.advance(0);
  const r = await hub.poll('s', 0, 0, { overheard: true });
  assert.deepStrictEqual(r.events, []);
});

test('an overheard event not yet picked up merges into the next one', async () => {
  const { hub, timers } = overheardHub({ overheardEveryMs: 0 });
  await hub.poll('s', 0, 0, { overheard: true }); // no poll is held open meanwhile
  hub.overhear('s', chat(1), 1);
  timers.advance(4000);
  hub.overhear('s', chat(1), 2);
  timers.advance(4000);
  const evs = await overheardOf(hub);
  assert.deepStrictEqual(evs.map((e) => e.messageIds), [[1, 2]]);
});

test('drop forgets what is held for the chat', async () => {
  const { hub, timers } = overheardHub();
  listen(hub);
  hub.overhear('s', chat(1), 1);
  hub.drop('s', 'telegram', 1);
  timers.advance(5000);
  assert.deepStrictEqual(await overheardOf(hub), []);
});

test('an overheard event wakes a waiting poll', async () => {
  const { hub, timers } = overheardHub();
  const p = hub.poll('s', 0, 60_000, { overheard: true });
  hub.overhear('s', chat(1), 7);
  timers.advance(4000);
  const r = await p;
  assert.deepStrictEqual(r.events.map((e) => [e.type, e.messageId]), [['overheard', 7]]);
});

test('an overheard event a poll already returned is not merged into the next one', async (t) => {
  const { hub, timers } = overheardHub({ overheardEveryMs: 0 });
  listen(hub);
  hub.overhear('s', chat(1), 1);
  timers.advance(4000);
  const first = await hub.poll('s', 0, 0, { overheard: true }); // handed out, not yet acknowledged
  assert.deepStrictEqual(first.events.map((e) => e.messageIds), [[1]]);
  hub.overhear('s', chat(1), 2);
  timers.advance(4000);
  const r = await hub.poll('s', 0, 0, { overheard: true });
  assert.deepStrictEqual(r.events.map((e) => e.messageIds), [[1], [2]]);
});

test('forget drops what is held and queued for a chat and tells a capable session', async (t) => {
  const { hub, timers } = overheardHub({ overheardEveryMs: 0 });
  listen(hub);
  hub.overhear('s', chat(1), 1);
  timers.advance(4000); // queued
  hub.overhear('s', chat(1), 2); // held
  hub.overhear('s', chat(2), 3);
  hub.forget('s', chat(1));
  timers.advance(30000);
  const r = await hub.poll('s', 0, 0, { overheard: true });
  assert.deepStrictEqual(
    r.events.map((e) => [e.type, e.chat.id]),
    [['overheard_off', 1], ['overheard', 2]],
  );
  // An old poller is not told.
  const old = overheardHub();
  old.hub.poll('s', 0, 0);
  old.hub.forget('s', chat(1));
  assert.deepStrictEqual((await old.hub.poll('s', 0, 0)).events, []);
});

test('stop clears every held timer', async () => {
  const { hub, timers } = overheardHub();
  listen(hub);
  hub.overhear('s', chat(1), 1);
  hub.overhear('s', chat(2), 2);
  assert.strictEqual(timers.pending(), 2);
  hub.stop();
  assert.strictEqual(timers.pending(), 0);
});
