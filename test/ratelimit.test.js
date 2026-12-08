'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createLimiter } = require('../lib/relay/ratelimit');

// A fake clock whose sleep advances time instantly, so tests take no real time.
function fakeClock() {
  const clock = { t: 0, sleeps: [] };
  clock.now = () => clock.t;
  clock.sleep = async (ms) => {
    clock.sleeps.push(ms);
    clock.t += ms;
  };
  return clock;
}

test('calls for one chat run in order', async () => {
  const clock = fakeClock();
  const limiter = createLimiter({ now: clock.now, sleep: clock.sleep });
  const order = [];
  const results = await Promise.all(
    [1, 2, 3, 4].map((n) => limiter.schedule('chat', async () => {
      order.push(n);
      return n * 10;
    })),
  );
  assert.deepEqual(order, [1, 2, 3, 4]);
  assert.deepEqual(results, [10, 20, 30, 40]);
});

test('second call in the same second is delayed about 1s', async () => {
  const clock = fakeClock();
  const limiter = createLimiter({ now: clock.now, sleep: clock.sleep });
  const times = [];
  await Promise.all([
    limiter.schedule('chat', () => times.push(clock.now())),
    limiter.schedule('chat', () => times.push(clock.now())),
  ]);
  assert.deepEqual(times, [0, 1000]);
  assert.deepEqual(clock.sleeps, [1000]);
});

test('the 21st call within a minute waits for the window', async () => {
  const clock = fakeClock();
  const limiter = createLimiter({ now: clock.now, sleep: clock.sleep });
  const times = [];
  await Promise.all(
    Array.from({ length: 21 }, () => limiter.schedule('chat', () => times.push(clock.now()))),
  );
  assert.deepEqual(times.slice(0, 20), Array.from({ length: 20 }, (_, i) => i * 1000));
  assert.equal(times[20], 60000);
});

test('different chats run independently', async () => {
  let now = 0;
  const pending = [];
  // This sleep never resolves on its own, so a delayed chat stays blocked.
  const sleep = (ms) => new Promise((resolve) => pending.push({ ms, resolve }));
  const limiter = createLimiter({ now: () => now, sleep });
  const ran = [];

  await limiter.schedule('a', () => ran.push('a1'));
  const a2 = limiter.schedule('a', () => ran.push('a2'));
  await limiter.schedule('b', () => ran.push('b1'));

  assert.deepEqual(ran, ['a1', 'b1']);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].ms, 1000);

  now = 1000;
  pending[0].resolve();
  await a2;
  assert.deepEqual(ran, ['a1', 'b1', 'a2']);
});

test('a rejected fn does not block the queue', async () => {
  const clock = fakeClock();
  const limiter = createLimiter({ now: clock.now, sleep: clock.sleep });
  const first = limiter.schedule('chat', async () => {
    throw new Error('boom');
  });
  const second = limiter.schedule('chat', async () => 'ok');
  await assert.rejects(first, /boom/);
  assert.equal(await second, 'ok');
});
