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
//
// Overheard messages: a message in a group that does not mention the bot is
// published as context like any other, and can also be offered with
// overhear(). Offers for one chat are held for a quiet window (`quietMs`
// after the last one, at most `maxHoldMs` after the first), then published
// as one { type: 'overheard', chat, messageIds, messageId } event naming the
// held messages in order (messageId is the last one, the one a reply
// answers). At most one such event per chat per `overheardEveryMs`. Only a
// session whose latest poll announced the capability (`overheard: true`),
// that is online and whose agent waited within `overheardIdleSec`, is
// offered anything; otherwise the offer is dropped, never queued. A mention
// in the chat drops what is held: those messages are already context for it.
const OVERHEARD_MAX = 20; // held message ids per chat, oldest dropped
function createHub({
  ringSize = 50,
  onlineWindowMs = 40000,
  bootGraceMs = 0,
  now = Date.now,
  quietMs = 4000,
  maxHoldMs = 15000,
  overheardEveryMs = 20000,
  overheardIdleSec = 60,
  setTimer = (fn, ms) => {
    const timer = setTimeout(fn, ms);
    if (timer.unref) timer.unref();
    return timer;
  },
  clearTimer = clearTimeout,
} = {}) {
  const sessions = new Map(); // sessionId -> { queue, nextSeq, lastPoll, waiter, idleSec, overheard, held, lastOverheard }
  const startedAt = now();
  const seqBase = Math.max(1, Math.floor(startedAt));

  function sessionState(sessionId) {
    let s = sessions.get(sessionId);
    if (!s) {
      s = {
        queue: [],
        nextSeq: seqBase,
        lastPoll: null,
        waiter: null,
        idleSec: 0,
        overheard: false, // the latest poll announced it takes overheard events
        held: new Map(), // chat key -> { chat, ids, firstAt, lastAt, timer }
        lastOverheard: new Map(), // chat key -> when its last overheard event was published
        handedUpTo: 0, // highest seq a poll has returned
      };
      sessions.set(sessionId, s);
    }
    return s;
  }

  function sameChat(a, platform, chatId) {
    return Boolean(a) && a.platform === platform && String(a.id) === String(chatId);
  }

  const keyOf = (chat) => chat.platform + ':' + String(chat.id);

  // The poll answer; remembers what was handed out, so an overheard event a
  // poll already returned is never merged into (and shown again by) a later one.
  function result(s, events, cursor) {
    if (events.length) s.handedUpTo = Math.max(s.handedUpTo, events[events.length - 1].seq);
    return { events, cursor: events.length ? events[events.length - 1].seq : cursor };
  }

  function settleWaiter(s, events) {
    const w = s.waiter;
    if (!w) return;
    s.waiter = null;
    clearTimeout(w.timer);
    w.resolve(result(s, events, w.cursor));
  }

  function publish(sessionId, event) {
    const s = sessionState(sessionId);
    const stored = { ...event, seq: s.nextSeq++ };
    // A question folds whatever was held or not yet picked up for its chat
    // into its context.
    if (stored.type === 'message' && stored.mentioned && stored.chat) {
      unhold(s, keyOf(stored.chat));
      s.queue = s.queue.filter((e) => !(e.type === 'overheard' && sameChat(e.chat, stored.chat.platform, stored.chat.id)));
    }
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
  // `overheard`: the poller takes overheard events (a CLI from 2.3.0 on).
  function poll(sessionId, cursor, waitMs, { idleSec = 0, overheard = false } = {}) {
    const s = sessionState(sessionId);
    s.lastPoll = now();
    s.idleSec = idleSec;
    s.overheard = Boolean(overheard);
    if (!s.overheard) for (const key of [...s.held.keys()]) unhold(s, key);
    if (!Number.isFinite(cursor)) cursor = 0;
    // A cursor at or past nextSeq was never handed out by this hub (a clock
    // set back between runs); honouring it would delete undelivered events.
    if (cursor >= s.nextSeq) cursor = 0;
    s.queue = s.queue.filter((e) => e.seq > cursor);
    // A newer poll replaces any older waiter, which resolves empty.
    settleWaiter(s, []);

    if (s.queue.length) return Promise.resolve(result(s, s.queue.slice(), cursor));

    return new Promise((resolve) => {
      const waiter = { resolve, cursor, timer: null };
      waiter.timer = setTimeout(() => {
        if (s.waiter === waiter) s.waiter = null;
        resolve(result(s, [], cursor));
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
    unhold(s, keyOf({ platform, id: chatId }));
    s.lastOverheard.delete(keyOf({ platform, id: chatId }));
  }

  // ---- overheard messages ----------------------------------------------------

  // Would the session take an overheard event now?
  function listening(sessionId, s) {
    return s.overheard && isOnline(sessionId) && s.idleSec < overheardIdleSec;
  }

  function unhold(s, key) {
    const h = s.held.get(key);
    if (!h) return;
    clearTimer(h.timer);
    s.held.delete(key);
  }

  function pruneLastOverheard(s) {
    const t = now();
    for (const [key, at] of s.lastOverheard) if (t - at >= overheardEveryMs) s.lastOverheard.delete(key);
  }

  function schedule(sessionId, s, key, h) {
    clearTimer(h.timer);
    pruneLastOverheard(s);
    let due = Math.min(h.lastAt + quietMs, h.firstAt + maxHoldMs);
    const last = s.lastOverheard.get(key);
    if (last !== undefined) due = Math.max(due, last + overheardEveryMs);
    h.timer = setTimer(() => release(sessionId, key), Math.max(0, due - now()));
  }

  // Offer a message that did not mention the bot. Returns whether it is held.
  function overhear(sessionId, chat, messageId) {
    const s = sessions.get(sessionId);
    if (!s || !chat || messageId == null || !listening(sessionId, s)) return false;
    const key = keyOf(chat);
    let h = s.held.get(key);
    if (!h) {
      h = { chat, ids: [], firstAt: now(), lastAt: now(), timer: null };
      s.held.set(key, h);
    }
    h.chat = chat;
    h.lastAt = now();
    h.ids.push(messageId);
    if (h.ids.length > OVERHEARD_MAX) h.ids.splice(0, h.ids.length - OVERHEARD_MAX);
    schedule(sessionId, s, key, h);
    return true;
  }

  function release(sessionId, key) {
    const s = sessions.get(sessionId);
    const h = s && s.held.get(key);
    if (!h) return;
    s.held.delete(key);
    if (!listening(sessionId, s)) return; // gone meanwhile: the messages stay context only
    // An earlier event for this chat that no poll has returned yet is merged
    // into this one, so the queue holds at most one unseen event per chat.
    let ids = h.ids;
    const i = s.queue.findIndex(
      (e) => e.type === 'overheard' && e.seq > s.handedUpTo && sameChat(e.chat, h.chat.platform, h.chat.id),
    );
    if (i >= 0) {
      ids = [...s.queue[i].messageIds, ...ids].slice(-OVERHEARD_MAX);
      s.queue.splice(i, 1);
    }
    s.lastOverheard.set(key, now());
    publish(sessionId, { type: 'overheard', chat: h.chat, messageIds: ids, messageId: ids[ids.length - 1] });
  }

  // The chat switched to "mentions only": nothing held or not yet picked up
  // for it is offered any more, and a session that takes overheard events
  // is told, so its CLI drops one it has not handed to the agent yet.
  function forget(sessionId, chat) {
    const s = sessions.get(sessionId);
    if (!s || !chat) return;
    unhold(s, keyOf(chat));
    s.queue = s.queue.filter((e) => !(e.type === 'overheard' && sameChat(e.chat, chat.platform, chat.id)));
    if (s.overheard) publish(sessionId, { type: 'overheard_off', chat });
  }

  // Clears every held timer (the relay is shutting down).
  function stop() {
    for (const s of sessions.values()) for (const key of [...s.held.keys()]) unhold(s, key);
  }

  return { publish, poll, isOnline, idleFor, drop, overhear, forget, stop };
}

module.exports = { createHub };
