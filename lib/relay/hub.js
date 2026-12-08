'use strict';

// In-memory message bus between the chat connectors and each owner's CLI.
// Connectors publish events for a session; the CLI long-polls them. Polling
// with cursor N acknowledges (and removes) every event with seq <= N.
// Nothing is written to disk.
//
// Seqs start from the hub's creation time in milliseconds, so a cursor kept
// by a daemon from an earlier run of the relay is always lower than any seq
// of this run and never acknowledges events it has not seen.
// During the first `bootGraceMs` every session counts as online: daemons
// have not re-polled yet, and mentions that arrived during a restart should
// be queued rather than answered "offline".
function createHub({ ringSize = 50, onlineWindowMs = 40000, bootGraceMs = 0, now = Date.now } = {}) {
  const sessions = new Map(); // sessionId -> { queue, nextSeq, lastPoll, waiter, idleSec }
  const startedAt = now();
  const seqBase = Math.max(1, Math.floor(startedAt));

  function sessionState(sessionId) {
    let s = sessions.get(sessionId);
    if (!s) {
      s = { queue: [], nextSeq: seqBase, lastPoll: null, waiter: null, idleSec: 0 };
      sessions.set(sessionId, s);
    }
    return s;
  }

  function sameChat(a, platform, chatId) {
    return Boolean(a) && a.platform === platform && String(a.id) === String(chatId);
  }

  function result(events, cursor) {
    return { events, cursor: events.length ? events[events.length - 1].seq : cursor };
  }

  function settleWaiter(s, events) {
    const w = s.waiter;
    if (!w) return;
    s.waiter = null;
    clearTimeout(w.timer);
    w.resolve(result(events, w.cursor));
  }

  function publish(sessionId, event) {
    const s = sessionState(sessionId);
    const stored = { ...event, seq: s.nextSeq++ };
    s.queue.push(stored);

    if (stored.type === 'message' && stored.chat) {
      const { platform, id } = stored.chat;
      let count = 0;
      for (const e of s.queue) {
        if (e.type === 'message' && sameChat(e.chat, platform, id)) count++;
      }
      while (count > ringSize) {
        const i = s.queue.findIndex((e) => e.type === 'message' && sameChat(e.chat, platform, id));
        s.queue.splice(i, 1);
        count--;
      }
    }

    settleWaiter(s, s.queue.slice());
    return stored.seq;
  }

  // `idleSec`: how long ago, per the latest poll, the session's agent last
  // waited for questions (0 while it waits).
  function poll(sessionId, cursor, waitMs, { idleSec = 0 } = {}) {
    const s = sessionState(sessionId);
    s.lastPoll = now();
    s.idleSec = idleSec;
    if (!Number.isFinite(cursor)) cursor = 0;
    // A cursor at or past nextSeq was never handed out by this hub (a clock
    // set back between runs); honouring it would delete undelivered events.
    if (cursor >= s.nextSeq) cursor = 0;
    s.queue = s.queue.filter((e) => e.seq > cursor);
    // A newer poll replaces any older waiter, which resolves empty.
    settleWaiter(s, []);

    if (s.queue.length) return Promise.resolve(result(s.queue.slice(), cursor));

    return new Promise((resolve) => {
      const waiter = { resolve, cursor, timer: null };
      waiter.timer = setTimeout(() => {
        if (s.waiter === waiter) s.waiter = null;
        resolve(result([], cursor));
      }, waitMs);
      s.waiter = waiter;
    });
  }

  function isOnline(sessionId) {
    if (now() - startedAt < bootGraceMs) return true;
    const s = sessions.get(sessionId);
    if (!s) return false;
    if (s.waiter) return true;
    return s.lastPoll !== null && now() - s.lastPoll <= onlineWindowMs;
  }

  function idleFor(sessionId) {
    const s = sessions.get(sessionId);
    return s ? s.idleSec : 0;
  }

  function drop(sessionId, platform, chatId) {
    const s = sessions.get(sessionId);
    if (!s) return;
    s.queue = s.queue.filter((e) => !sameChat(e.chat, platform, chatId));
  }

  return { publish, poll, isOnline, idleFor, drop };
}

module.exports = { createHub };
