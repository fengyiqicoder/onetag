'use strict';

// Timers driven by a test clock ({ t }): advance(ms) moves the clock and runs
// every timer that falls due, in order. Nothing waits in real time.
function createFakeTimers(clock) {
  let nextId = 1;
  const timers = new Map(); // id -> { at, fn }
  const setTimer = (fn, ms) => {
    const id = nextId++;
    timers.set(id, { at: clock.t + Math.max(0, ms), fn });
    return id;
  };
  const clearTimer = (id) => {
    timers.delete(id);
  };
  function advance(ms) {
    const end = clock.t + ms;
    for (;;) {
      let first = null;
      for (const [id, timer] of timers) if (timer.at <= end && (!first || timer.at < first[1].at)) first = [id, timer];
      if (!first) break;
      timers.delete(first[0]);
      clock.t = Math.max(clock.t, first[1].at);
      first[1].fn();
    }
    clock.t = end;
  }
  return { setTimer, clearTimer, advance, pending: () => timers.size };
}

module.exports = { createFakeTimers };
