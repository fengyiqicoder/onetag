'use strict';

const SECOND = 1000;
const MINUTE = 60 * SECOND;

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Per-chat outgoing send limiter. Calls for one chat run one at a time, in the
// order they were scheduled, spaced so that no more than `perSecond` start in
// any 1s window and no more than `perMinute` start in any 60s window.
// Different chats have separate queues and never wait on each other.
function createLimiter({ perSecond = 1, perMinute = 20, now = Date.now, sleep = realSleep } = {}) {
  const chats = new Map(); // chatId -> { tail: Promise, starts: number[] }

  function chatState(chatId) {
    let state = chats.get(chatId);
    if (!state) {
      state = { tail: Promise.resolve(), starts: [] };
      chats.set(chatId, state);
    }
    return state;
  }

  // How long to wait before another call may start, given past start times.
  function delayFor(starts, t) {
    let wait = 0;
    const inSecond = starts.filter((s) => s > t - SECOND);
    if (inSecond.length >= perSecond) {
      wait = Math.max(wait, inSecond[inSecond.length - perSecond] + SECOND - t);
    }
    if (starts.length >= perMinute) {
      wait = Math.max(wait, starts[starts.length - perMinute] + MINUTE - t);
    }
    return wait;
  }

  async function waitForSlot(state) {
    for (;;) {
      const t = now();
      while (state.starts.length && state.starts[0] <= t - MINUTE) state.starts.shift();
      const wait = delayFor(state.starts, t);
      if (wait <= 0) {
        state.starts.push(t);
        return;
      }
      await sleep(wait);
    }
  }

  function schedule(chatId, fn) {
    const state = chatState(chatId);
    const run = state.tail.then(async () => {
      await waitForSlot(state);
      return fn();
    });
    // Keep the queue moving even when fn rejects; the caller still sees the error.
    state.tail = run.catch(() => {});
    return run;
  }

  return { schedule };
}

module.exports = { createLimiter };
