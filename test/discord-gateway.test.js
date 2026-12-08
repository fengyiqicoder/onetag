'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { FakeWebSocket } = require('./fake-discord');
const { createGateway } = require('../lib/relay/discord-gateway');

const TOKEN = 'bot-token-SECRET-xyz789';
const GATEWAY = 'wss://gateway.discord.gg';
const RESUME = 'wss://us-east1-b.gateway.discord.gg';
const Q = '/?v=10&encoding=json';
const HELLO = { op: 10, d: { heartbeat_interval: 1000 } };
const READY = (s = 1) => ({
  op: 0,
  t: 'READY',
  s,
  d: { session_id: 'sess-1', resume_gateway_url: RESUME, user: { id: '1', username: 'OneTagAi' } },
});

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

// A fake clock: timers only fire when the test advances time.
function fakeClock() {
  const clock = { t: 0, timers: [], nextId: 1 };
  clock.now = () => clock.t;
  clock.setTimer = (fn, ms) => {
    const id = clock.nextId++;
    clock.timers.push({ id, at: clock.t + Math.max(0, ms || 0), fn });
    return id;
  };
  clock.clearTimer = (id) => {
    clock.timers = clock.timers.filter((x) => x.id !== id);
  };
  clock.advance = async (ms) => {
    const target = clock.t + ms;
    await flush();
    for (;;) {
      const due = clock.timers.filter((x) => x.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      clock.timers = clock.timers.filter((x) => x !== due);
      clock.t = due.at;
      due.fn();
      await flush();
    }
    clock.t = target;
    await flush();
  };
  return clock;
}

function stubRest(responses) {
  const rest = { calls: [] };
  rest.request = async (method, path) => {
    rest.calls.push(`${method} ${path}`);
    const next = typeof responses === 'function' ? responses(rest.calls.length) : responses;
    if (next instanceof Error) throw next;
    return next;
  };
  return rest;
}

const BOT = (remaining = 1000, resetAfter = 0) => ({
  url: GATEWAY,
  shards: 1,
  session_start_limit: { total: 1000, remaining, reset_after: resetAfter, max_concurrency: 1 },
});

function setup(t, options = {}) {
  FakeWebSocket.instances = [];
  const clock = fakeClock();
  const logs = [];
  const dispatches = [];
  const rest = options.rest || stubRest(BOT());
  const gw = createGateway({
    token: TOKEN,
    rest,
    WebSocketImpl: options.WebSocketImpl || FakeWebSocket,
    onDispatch: (ev, d) => dispatches.push([ev, d]),
    log: (...args) => logs.push(args.map(String).join(' ')),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    random: options.random || (() => 0.5),
  });
  t.after(async () => {
    await gw.stop().catch(() => {});
    for (const line of logs) assert.ok(!line.includes(TOKEN), `token leaked into log: ${line}`);
  });
  const ws = (i) => FakeWebSocket.instances[i];
  const last = () => FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
  return { gw, clock, logs, dispatches, rest, ws, last };
}

// start, Hello, Identify, READY.
async function ready(t, options) {
  const env = setup(t, options);
  const started = env.gw.start();
  await flush();
  env.ws(0).serverOpen();
  env.ws(0).serverSend(HELLO);
  await env.clock.advance(0);
  env.ws(0).serverSend(READY(1));
  await started;
  return env;
}

const ops = (sock, op) => sock.sent.filter((f) => f.op === op);

test('connects with v=10 and encoding=json to the url from /gateway/bot', async (t) => {
  const { gw, rest, ws } = setup(t);
  gw.start().catch(() => {});
  await flush();
  assert.deepStrictEqual(rest.calls, ['GET /gateway/bot']);
  assert.strictEqual(FakeWebSocket.instances.length, 1);
  assert.strictEqual(ws(0).url, `${GATEWAY}${Q}`);
  assert.strictEqual(gw.state(), 'connecting');
});

test('first heartbeat after interval*jitter, then every interval, carrying the last seq', async (t) => {
  const { gw, clock, ws } = setup(t, { random: () => 0.25 });
  gw.start().catch(() => {});
  await flush();
  ws(0).serverSend(HELLO);
  await clock.advance(249);
  assert.strictEqual(ops(ws(0), 1).length, 0);
  await clock.advance(1);
  assert.deepStrictEqual(ops(ws(0), 1), [{ op: 1, d: null }]);
  ws(0).serverSend({ op: 11 });
  ws(0).serverSend({ op: 0, t: 'MESSAGE_CREATE', s: 5, d: {} });
  await clock.advance(999);
  assert.strictEqual(ops(ws(0), 1).length, 1);
  await clock.advance(1);
  assert.deepStrictEqual(ops(ws(0), 1), [
    { op: 1, d: null },
    { op: 1, d: 5 },
  ]);
  ws(0).serverSend({ op: 11 });
  await clock.advance(1000);
  assert.strictEqual(ops(ws(0), 1).length, 3);
  assert.strictEqual(ws(0).closedWith, null);
});

test('identify carries intents 37377 and the token', async (t) => {
  const { gw, clock, ws } = setup(t);
  gw.start().catch(() => {});
  await flush();
  ws(0).serverSend(HELLO);
  await clock.advance(0);
  const ids = ops(ws(0), 2);
  assert.strictEqual(ids.length, 1);
  assert.deepStrictEqual(ids[0].d, {
    token: TOKEN,
    intents: 37377,
    properties: { os: 'linux', browser: 'onetag', device: 'onetag' },
  });
  assert.strictEqual(ops(ws(0), 6).length, 0);
});

test('start resolves on READY and stores session_id and resume_gateway_url', async (t) => {
  const { gw, clock, ws } = setup(t);
  let resolved = false;
  const started = gw.start().then(() => (resolved = true));
  await flush();
  ws(0).serverSend(HELLO);
  await clock.advance(0);
  assert.strictEqual(resolved, false);
  ws(0).serverSend(READY(1));
  await started;
  assert.strictEqual(resolved, true);
  assert.strictEqual(gw.state(), 'ready');
  // The stored session shows up in the next resume.
  ws(0).serverSend({ op: 7, d: null });
  await clock.advance(0);
  assert.strictEqual(FakeWebSocket.instances[1].url, `${RESUME}${Q}`);
  FakeWebSocket.instances[1].serverSend(HELLO);
  await clock.advance(0);
  assert.strictEqual(ops(FakeWebSocket.instances[1], 6)[0].d.session_id, 'sess-1');
});

test('a missed heartbeat ACK closes with 4000 and resumes on resume_gateway_url with session_id and seq', async (t) => {
  const { gw, clock, ws, rest } = await ready(t);
  ws(0).serverSend({ op: 0, t: 'MESSAGE_CREATE', s: 7, d: {} });
  await clock.advance(500); // first heartbeat, never ACKed
  assert.strictEqual(ops(ws(0), 1).length, 1);
  assert.strictEqual(ws(0).closedWith, null);
  await clock.advance(1000); // the next one is due: zombied
  assert.strictEqual(ws(0).closedWith, 4000);
  assert.strictEqual(ops(ws(0), 1).length, 1, 'no heartbeat on a zombied connection');
  await clock.advance(1000);
  assert.strictEqual(FakeWebSocket.instances.length, 2);
  const next = ws(1);
  assert.strictEqual(next.url, `${RESUME}${Q}`);
  assert.strictEqual(gw.state(), 'resuming');
  next.serverSend(HELLO);
  await clock.advance(0);
  assert.deepStrictEqual(ops(next, 6), [{ op: 6, d: { token: TOKEN, session_id: 'sess-1', seq: 7 } }]);
  assert.strictEqual(ops(next, 2).length, 0, 'resume does not identify');
  next.serverSend({ op: 0, t: 'RESUMED', s: 8, d: {} });
  assert.strictEqual(gw.state(), 'ready');
  assert.deepStrictEqual(rest.calls, ['GET /gateway/bot']);
});

test('server op 1 gets an immediate heartbeat', async (t) => {
  const { ws } = await ready(t);
  ws(0).serverSend({ op: 0, t: 'X', s: 3, d: {} });
  ws(0).serverSend({ op: 1, d: null });
  assert.deepStrictEqual(ops(ws(0), 1), [{ op: 1, d: 3 }]);
});

test('op 7 reconnect resumes, it does not identify', async (t) => {
  const { clock, ws } = await ready(t);
  ws(0).serverSend({ op: 7, d: null });
  assert.strictEqual(ws(0).closedWith, 4000);
  await clock.advance(0);
  assert.strictEqual(ws(1).url, `${RESUME}${Q}`);
  ws(1).serverSend(HELLO);
  await clock.advance(0);
  assert.deepStrictEqual(ops(ws(1), 6), [{ op: 6, d: { token: TOKEN, session_id: 'sess-1', seq: 1 } }]);
  assert.strictEqual(ops(ws(1), 2).length, 0);
});

test('op 9 d=true resumes', async (t) => {
  const { clock, ws } = await ready(t);
  ws(0).serverSend({ op: 9, d: true });
  assert.strictEqual(ws(0).closedWith, 4000);
  await clock.advance(0);
  assert.strictEqual(ws(1).url, `${RESUME}${Q}`);
  ws(1).serverSend(HELLO);
  await clock.advance(0);
  assert.strictEqual(ops(ws(1), 6).length, 1);
  assert.strictEqual(ops(ws(1), 2).length, 0);
});

test('op 9 d=false waits 1-5s and identifies on a fresh connection', async (t) => {
  const { gw, clock, ws } = await ready(t);
  ws(0).serverSend({ op: 9, d: false });
  assert.notStrictEqual(ws(0).closedWith, null);
  await clock.advance(2999); // 1000 + 0.5 * 4000 = 3000
  assert.strictEqual(FakeWebSocket.instances.length, 1);
  await clock.advance(1);
  assert.strictEqual(FakeWebSocket.instances.length, 2);
  assert.strictEqual(ws(1).url, `${GATEWAY}${Q}`, 'fresh connection to the cached url, not the resume url');
  assert.strictEqual(gw.state(), 'connecting');
  ws(1).serverSend(HELLO);
  await clock.advance(0);
  assert.strictEqual(ops(ws(1), 2).length, 1);
  assert.strictEqual(ops(ws(1), 6).length, 0);
  // Only one Identify per connection, even if Hello repeats.
  ws(1).serverSend(HELLO);
  await clock.advance(2000);
  assert.strictEqual(ops(ws(1), 2).length, 1);
});

test('close 4004 stops for good and never reconnects', async (t) => {
  const { gw, clock, ws, logs } = setup(t);
  const started = gw.start();
  await flush();
  ws(0).serverSend(HELLO);
  await clock.advance(0);
  ws(0).serverClose(4004, 'Authentication failed!');
  await assert.rejects(started, /4004/);
  assert.strictEqual(gw.state(), 'stopped: 4004 Authentication failed');
  assert.ok(logs.some((l) => l.includes('discord gateway stopped: 4004 Authentication failed')));
  await clock.advance(10 * 60 * 1000);
  assert.strictEqual(FakeWebSocket.instances.length, 1);
  assert.strictEqual(clock.timers.length, 0);
});

test('close 4014 stops with state "stopped: 4014 Disallowed intent(s)"', async (t) => {
  const { gw, clock, ws, logs } = await ready(t);
  ws(0).serverClose(4014, '');
  assert.strictEqual(gw.state(), 'stopped: 4014 Disallowed intent(s)');
  assert.ok(logs.includes('discord gateway stopped: 4014 Disallowed intent(s)'));
  await clock.advance(10 * 60 * 1000);
  assert.strictEqual(FakeWebSocket.instances.length, 1);
});

test('close 4000 reconnects with backoff and resumes', async (t) => {
  const { gw, clock, ws } = await ready(t);
  ws(0).serverClose(4000, 'Unknown error');
  assert.strictEqual(gw.state(), 'resuming');
  await clock.advance(999);
  assert.strictEqual(FakeWebSocket.instances.length, 1);
  await clock.advance(1);
  assert.strictEqual(FakeWebSocket.instances.length, 2);
  assert.strictEqual(ws(1).url, `${RESUME}${Q}`);
  ws(1).serverClose(4000, ''); // fails again before RESUMED: 2 s
  await clock.advance(1999);
  assert.strictEqual(FakeWebSocket.instances.length, 2);
  await clock.advance(1);
  assert.strictEqual(FakeWebSocket.instances.length, 3);
  ws(2).serverError(); // a socket error counts too: 4 s
  await clock.advance(3999);
  assert.strictEqual(FakeWebSocket.instances.length, 3);
  await clock.advance(1);
  assert.strictEqual(FakeWebSocket.instances.length, 4);
  ws(3).serverSend(HELLO);
  await clock.advance(0);
  assert.strictEqual(ops(ws(3), 6).length, 1);
  assert.strictEqual(ops(ws(3), 2).length, 0);
  ws(3).serverSend({ op: 0, t: 'RESUMED', s: 2, d: {} });
  assert.strictEqual(gw.state(), 'ready');
  ws(3).serverSend({ op: 11 });
  ws(3).serverClose(1006, ''); // backoff was reset by RESUMED: 1 s
  await clock.advance(1000);
  assert.strictEqual(FakeWebSocket.instances.length, 5);
});

test('the backoff is capped at 30 s', async (t) => {
  const { clock, ws } = await ready(t);
  const delays = [];
  for (let i = 0; i < 8; i++) {
    const before = FakeWebSocket.instances.length;
    ws(before - 1).serverClose(4000, '');
    const t0 = clock.t;
    while (FakeWebSocket.instances.length === before) await clock.advance(1000);
    delays.push(clock.t - t0);
  }
  assert.deepStrictEqual(delays, [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
});

test('a 401 from /gateway/bot rejects start before any socket opens', async (t) => {
  const err = Object.assign(new Error('discord GET /gateway/bot failed: 401 401: Unauthorized'), { status: 401 });
  const { gw } = setup(t, { rest: stubRest(err) });
  await assert.rejects(gw.start(), { message: 'discord token rejected' });
  assert.strictEqual(FakeWebSocket.instances.length, 0);
});

test('identify waits when session_start_limit.remaining is 10 or less', async (t) => {
  const rest = stubRest((n) => (n <= 2 ? BOT(5, 60000) : BOT(1000, 0)));
  const { gw, clock, logs, ws } = setup(t, { rest });
  gw.start().catch(() => {});
  await flush();
  assert.strictEqual(FakeWebSocket.instances.length, 0, 'no socket while the budget is low');
  assert.strictEqual(gw.state(), 'connecting');
  assert.ok(logs.includes('discord identify budget low (5 left), waiting 60s'), logs.join('\n'));
  await clock.advance(59999);
  assert.strictEqual(FakeWebSocket.instances.length, 0);
  await clock.advance(1);
  assert.strictEqual(FakeWebSocket.instances.length, 1);
  ws(0).serverSend(HELLO);
  await clock.advance(0);
  assert.strictEqual(ops(ws(0), 2).length, 1);
});

test('the local identify count is decremented and re-checked before each identify', async (t) => {
  // 11 left at start: one Identify is allowed, then 10 left means re-fetch first.
  const rest = stubRest((n) => (n === 1 ? BOT(11, 5000) : n === 2 ? BOT(10, 5000) : BOT(900, 0)));
  const { clock, ws, logs } = await ready(t, { rest });
  assert.deepStrictEqual(rest.calls, ['GET /gateway/bot']);
  ws(0).serverSend({ op: 9, d: false });
  await clock.advance(3000);
  assert.strictEqual(rest.calls.length, 2);
  assert.strictEqual(FakeWebSocket.instances.length, 1);
  assert.ok(logs.includes('discord identify budget low (10 left), waiting 5s'));
  await clock.advance(5000);
  assert.strictEqual(FakeWebSocket.instances.length, 2);
});

test('dispatches reach onDispatch with t and d in order', async (t) => {
  const { ws, dispatches } = await ready(t);
  ws(0).serverSend({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: { id: 'a' } });
  ws(0).serverSend({ op: 11 });
  ws(0).serverSend({ op: 0, t: 'GUILD_CREATE', s: 3, d: { id: 'g' } });
  ws(0).serverSend({ op: 0, t: 'MESSAGE_CREATE', s: 4, d: { id: 'b' } });
  assert.deepStrictEqual(
    dispatches.map(([ev]) => ev),
    ['READY', 'MESSAGE_CREATE', 'GUILD_CREATE', 'MESSAGE_CREATE'],
  );
  assert.deepStrictEqual(dispatches[1], ['MESSAGE_CREATE', { id: 'a' }]);
  assert.deepStrictEqual(dispatches[3], ['MESSAGE_CREATE', { id: 'b' }]);
});

test('a throwing onDispatch is logged and does not break the connection', async (t) => {
  FakeWebSocket.instances = [];
  const clock = fakeClock();
  const logs = [];
  const gw = createGateway({
    token: TOKEN,
    rest: stubRest(BOT()),
    WebSocketImpl: FakeWebSocket,
    onDispatch: (ev) => {
      if (ev === 'BOOM') throw new Error('handler broke');
    },
    log: (...a) => logs.push(a.join(' ')),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    random: () => 0.5,
  });
  t.after(() => gw.stop());
  const started = gw.start();
  await flush();
  const sock = FakeWebSocket.instances[0];
  sock.serverSend(HELLO);
  sock.serverSend(READY(1));
  await started;
  sock.serverSend({ op: 0, t: 'BOOM', s: 2, d: {} });
  assert.strictEqual(gw.state(), 'ready');
  assert.strictEqual(sock.closedWith, null);
  assert.ok(logs.some((l) => l.includes('handler broke')));
});

test('a frame that does not parse closes with 4000 and resumes', async (t) => {
  const { clock, ws } = await ready(t);
  ws(0).serverSend('{not json');
  assert.strictEqual(ws(0).closedWith, 4000);
  await clock.advance(1000);
  assert.strictEqual(ws(1).url, `${RESUME}${Q}`);
});

test('stop closes with 1000 and no timer fires afterwards', async (t) => {
  const { gw, clock, ws } = await ready(t);
  await gw.stop();
  assert.strictEqual(ws(0).closedWith, 1000);
  assert.match(gw.state(), /^stopped: /);
  assert.strictEqual(clock.timers.length, 0);
  const sentBefore = ws(0).sent.length;
  await clock.advance(10 * 60 * 1000);
  assert.strictEqual(ws(0).sent.length, sentBefore);
  assert.strictEqual(FakeWebSocket.instances.length, 1);
});

test('stop during a reconnect backoff cancels it', async (t) => {
  const { gw, clock, ws } = await ready(t);
  ws(0).serverClose(4000, '');
  await gw.stop();
  assert.strictEqual(clock.timers.length, 0);
  await clock.advance(60000);
  assert.strictEqual(FakeWebSocket.instances.length, 1);
});

test('never sends more than 2 gateway events in one second', async (t) => {
  const times = [];
  let clockRef;
  class TimedWebSocket extends FakeWebSocket {
    send(str) {
      times.push(clockRef.t);
      super.send(str);
    }
  }
  const env = setup(t, { WebSocketImpl: TimedWebSocket });
  clockRef = env.clock;
  const { gw, clock, ws } = env;
  gw.start().catch(() => {});
  await flush();
  ws(0).serverSend({ op: 10, d: { heartbeat_interval: 100000 } }); // identify at t=0
  for (let i = 0; i < 9; i++) ws(0).serverSend({ op: 1, d: null }); // nine immediate heartbeats requested
  await clock.advance(0);
  assert.strictEqual(ws(0).sent.length, 2);
  await clock.advance(999);
  assert.strictEqual(ws(0).sent.length, 2);
  await clock.advance(1);
  assert.strictEqual(ws(0).sent.length, 4);
  await clock.advance(10000);
  assert.ok(ws(0).sent.length >= 10, `all queued sends went out (${ws(0).sent.length})`);
  for (let i = 0; i + 2 < times.length; i++) {
    assert.ok(times[i + 2] - times[i] >= 1000, `3 sends within 1 s at ${times.slice(i, i + 3)}`);
  }
});

// ---- fix round 1 ----------------------------------------------------------

test('a rejected promise from an async onDispatch is logged, not unhandled', async (t) => {
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));
  FakeWebSocket.instances = [];
  const clock = fakeClock();
  const logs = [];
  const gw = createGateway({
    token: TOKEN,
    rest: stubRest(BOT()),
    WebSocketImpl: FakeWebSocket,
    onDispatch: async (ev) => {
      if (ev === 'BOOM') throw new Error('async handler broke');
    },
    log: (...a) => logs.push(a.join(' ')),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    random: () => 0.5,
  });
  t.after(() => gw.stop());
  const started = gw.start();
  await flush();
  const sock = FakeWebSocket.instances[0];
  sock.serverSend(HELLO);
  sock.serverSend(READY(1));
  await started;
  sock.serverSend({ op: 0, t: 'BOOM', s: 2, d: {} });
  await flush();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepStrictEqual(unhandled, []);
  assert.ok(logs.some((l) => l.includes('discord dispatch BOOM failed: async handler broke')), logs.join('\n'));
  assert.strictEqual(gw.state(), 'ready');
});

test('repeated op 7 without READY or RESUMED falls back to the backoff', async (t) => {
  const { clock, ws, logs, gw } = await ready(t);
  ws(0).serverSend({ op: 7, d: null }); // first one: immediate
  assert.ok(logs.some((l) => l.includes('op 7')));
  await clock.advance(0);
  assert.strictEqual(FakeWebSocket.instances.length, 2);
  ws(1).serverSend(HELLO);
  await clock.advance(0);
  ws(1).serverSend({ op: 7, d: null }); // no RESUMED in between: 1 s backoff
  await clock.advance(999);
  assert.strictEqual(FakeWebSocket.instances.length, 2);
  await clock.advance(1);
  assert.strictEqual(FakeWebSocket.instances.length, 3);
  ws(2).serverSend({ op: 9, d: true }); // still nothing: 2 s
  assert.ok(logs.some((l) => l.includes('op 9')));
  await clock.advance(1999);
  assert.strictEqual(FakeWebSocket.instances.length, 3);
  await clock.advance(1);
  assert.strictEqual(FakeWebSocket.instances.length, 4);
  ws(3).serverSend(HELLO);
  await clock.advance(0);
  ws(3).serverSend({ op: 0, t: 'RESUMED', s: 2, d: {} });
  assert.strictEqual(gw.state(), 'ready');
  ws(3).serverSend({ op: 7, d: null }); // RESUMED restored the immediate reconnect
  await clock.advance(0);
  assert.strictEqual(FakeWebSocket.instances.length, 5);
});

test('repeated missed ACKs without RESUMED fall back to the backoff', async (t) => {
  const { clock, ws } = await ready(t);
  await clock.advance(1500); // heartbeat at 500 never ACKed, zombie at 1500
  assert.strictEqual(ws(0).closedWith, 4000);
  await clock.advance(0);
  assert.strictEqual(FakeWebSocket.instances.length, 2);
  ws(1).serverSend(HELLO);
  await clock.advance(1500); // zombied again, no RESUMED
  assert.strictEqual(ws(1).closedWith, 4000);
  await clock.advance(999);
  assert.strictEqual(FakeWebSocket.instances.length, 2);
  await clock.advance(1);
  assert.strictEqual(FakeWebSocket.instances.length, 3);
});

test('stop while start awaits /gateway/bot makes start settle', async (t) => {
  let release;
  const rest = {
    calls: [],
    request: () => new Promise((r) => (release = () => r(BOT()))),
  };
  const { gw } = setup(t, { rest });
  const started = gw.start();
  await flush();
  await gw.stop();
  await assert.rejects(started, /stopped/);
  release();
  await flush();
  assert.strictEqual(FakeWebSocket.instances.length, 0);
  assert.match(gw.state(), /^stopped: /);
});

test('a second start returns the same promise and opens no second socket', async (t) => {
  const { gw, ws, rest } = setup(t);
  const a = gw.start();
  const b = gw.start();
  assert.strictEqual(a, b);
  await flush();
  assert.strictEqual(FakeWebSocket.instances.length, 1);
  assert.strictEqual(rest.calls.length, 1);
  ws(0).serverSend(HELLO);
  ws(0).serverSend(READY(1));
  await a;
  const c = gw.start();
  assert.strictEqual(c, a);
  await c;
  await flush();
  assert.strictEqual(FakeWebSocket.instances.length, 1);
});

test('a low budget with reset_after 0 waits at least 60 s before fetching again', async (t) => {
  const rest = stubRest((n) => (n <= 2 ? BOT(3, 0) : BOT(1000, 0)));
  const { gw, clock, logs } = setup(t, { rest });
  gw.start().catch(() => {});
  await flush();
  assert.strictEqual(rest.calls.length, 2);
  assert.ok(logs.includes('discord identify budget low (3 left), waiting 60s'), logs.join('\n'));
  await clock.advance(59999);
  assert.strictEqual(rest.calls.length, 2);
  assert.strictEqual(FakeWebSocket.instances.length, 0);
  await clock.advance(1);
  assert.strictEqual(rest.calls.length, 3);
  assert.strictEqual(FakeWebSocket.instances.length, 1);
});

test('a 401 from /gateway/bot on a reconnect stops the gateway for good', async (t) => {
  const unauthorized = Object.assign(new Error('401'), { status: 401 });
  // 11 left: the first Identify is fine; the next one re-fetches and gets a 401.
  const rest = stubRest((n) => (n === 1 ? BOT(11, 5000) : unauthorized));
  const { gw, clock, ws, logs } = await ready(t, { rest });
  ws(0).serverSend({ op: 9, d: false });
  await clock.advance(3000);
  assert.strictEqual(rest.calls.length, 2);
  assert.strictEqual(gw.state(), 'stopped: 401 token rejected');
  assert.ok(logs.includes('discord gateway stopped: 401 token rejected'));
  await clock.advance(10 * 60 * 1000);
  assert.strictEqual(rest.calls.length, 2);
  assert.strictEqual(FakeWebSocket.instances.length, 1);
  assert.strictEqual(clock.timers.length, 0);
});

test('a 401 at start also stops the gateway for good', async (t) => {
  const err = Object.assign(new Error('401'), { status: 401 });
  const { gw } = setup(t, { rest: stubRest(err) });
  await assert.rejects(gw.start(), { message: 'discord token rejected' });
  assert.strictEqual(gw.state(), 'stopped: 401 token rejected');
});

test('late events from an old socket after a reconnect are ignored', async (t) => {
  const { clock, ws, dispatches, gw } = await ready(t);
  ws(0).serverSend({ op: 7, d: null });
  await clock.advance(0);
  assert.strictEqual(FakeWebSocket.instances.length, 2);
  const before = dispatches.length;
  ws(0).serverSend({ op: 0, t: 'MESSAGE_CREATE', s: 99, d: { id: 'late' } });
  ws(0).serverSend({ op: 1, d: null });
  ws(0).serverSend({ op: 7, d: null });
  ws(0).serverError();
  ws(0).serverClose(4004, '');
  await clock.advance(60000);
  assert.strictEqual(dispatches.length, before);
  assert.strictEqual(FakeWebSocket.instances.length, 2);
  assert.notStrictEqual(gw.state().startsWith('stopped'), true);
  ws(1).serverSend(HELLO);
  await clock.advance(0);
  assert.deepStrictEqual(ops(ws(1), 6)[0].d.seq, 1, 'the late frame did not move seq');
});

test('a non-401 failure of the first /gateway/bot is retried with backoff and start resolves on READY', async (t) => {
  const down = Object.assign(new Error('discord GET /gateway/bot failed: 502'), { status: 502 });
  const rest = stubRest((n) => (n <= 2 ? down : n === 3 ? { shards: 1 } : BOT()));
  const { gw, clock, logs } = setup(t, { rest });
  let settled = null;
  const started = gw.start().then(
    () => (settled = 'resolved'),
    (err) => (settled = err),
  );
  await flush();
  assert.strictEqual(settled, null);
  assert.strictEqual(gw.state(), 'connecting');
  assert.strictEqual(FakeWebSocket.instances.length, 0);
  assert.ok(logs.some((l) => l.startsWith('discord gateway connect failed:')), logs.join('\n'));
  await clock.advance(1000); // 2nd fetch: fails again
  assert.strictEqual(rest.calls.length, 2);
  assert.strictEqual(FakeWebSocket.instances.length, 0);
  await clock.advance(2000); // 3rd fetch: no url, treated as a failure
  assert.strictEqual(rest.calls.length, 3);
  assert.strictEqual(FakeWebSocket.instances.length, 0);
  await clock.advance(4000); // 4th fetch works
  assert.strictEqual(rest.calls.length, 4);
  assert.strictEqual(FakeWebSocket.instances.length, 1);
  const sock = FakeWebSocket.instances[0];
  sock.serverOpen();
  sock.serverSend(HELLO);
  await clock.advance(0);
  sock.serverSend(READY(1));
  await started;
  assert.strictEqual(settled, 'resolved');
  assert.strictEqual(gw.state(), 'ready');
});

test('stop during a first /gateway/bot retry makes start reject and stops retrying', async (t) => {
  const down = Object.assign(new Error('502'), { status: 502 });
  const rest = stubRest(down);
  const { gw, clock } = setup(t, { rest });
  const started = gw.start();
  started.catch(() => {});
  await flush();
  await gw.stop();
  await assert.rejects(started, /stopped/);
  await clock.advance(60000);
  assert.strictEqual(rest.calls.length, 1);
  assert.strictEqual(clock.timers.length, 0);
});

test('a 401 on a first /gateway/bot retry stops for good and rejects start', async (t) => {
  const down = Object.assign(new Error('502'), { status: 502 });
  const unauthorized = Object.assign(new Error('401'), { status: 401 });
  const rest = stubRest((n) => (n === 1 ? down : unauthorized));
  const { gw, clock } = setup(t, { rest });
  const started = gw.start();
  started.catch(() => {});
  await clock.advance(1000);
  await assert.rejects(started, { message: 'discord token rejected' });
  assert.strictEqual(gw.state(), 'stopped: 401 token rejected');
});
