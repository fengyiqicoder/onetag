'use strict';

const { splitMessage, sanitizeName } = require('../shared/text');
const { TEXT, capText } = require('./texts');
const { createClaims, format } = require('./claims');

const PLATFORM = 'telegram';
const POLL_TIMEOUT_SEC = 25;
const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 30000;
const GET_UPDATES_TIMEOUT_MS = 35000; // the long poll itself holds for 25 s
const CALL_TIMEOUT_MS = 15000;
const IDLE_NOTICE_SEC = 600; // nobody has waited for questions this long
const IDLE_NOTICE_EVERY_MS = 10 * 60 * 1000; // per chat
const CODE_REPLY_EVERY_MS = 60 * 1000; // per chat
const REPLY_TEXT_MAX = 2000;

const KINDS = { private: 'dm', group: 'group', supergroup: 'group' };
const START = /^\/start(?:@(\S+))?(?:\s+(\S+))?\s*$/;
const HELP = /^\/help(?:@(\S+))?\s*$/;
const CONNECT = /^\/connect(?:@(\S+))?\s*$/;
const JOINED = new Set(['member', 'administrator']);
const OUTSIDE = new Set(['left', 'kicked']);
const JOIN_DELAY_MS = 2000;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function personName(user) {
  const full = [user.first_name, user.last_name].filter(Boolean).join(' ');
  return sanitizeName(full || user.username);
}

// The Telegram side of the relay: turns updates into hub events for the bound
// session, performs binding when someone opens a link, and sends replies.
// Chat content passes through memory only; nothing here touches disk.
function createTelegram({
  token,
  username,
  apiBase = 'https://api.telegram.org',
  store,
  hub,
  limiter,
  fetch = globalThis.fetch,
  log = (...args) => console.error(...args),
  getUpdatesTimeoutMs = GET_UPDATES_TIMEOUT_MS,
  callTimeoutMs = CALL_TIMEOUT_MS,
  now = Date.now,
  claims = createClaims({ now }),
  joinDelayMs = JOIN_DELAY_MS,
}) {
  let botId = null;
  let botUsername = username;
  let running = false;
  let loop = null;
  let controller = null;
  let wake = null; // resolves the current backoff sleep early on stop()

  // Every API call is cut off after its time limit (a dead connection would
  // otherwise hang it for minutes) or when `signal` (stop) aborts.
  async function call(method, body, signal) {
    const limit = method === 'getUpdates' ? getUpdatesTimeoutMs : callTimeoutMs;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error(`telegram ${method} timed out after ${limit} ms`)), limit);
    const onStop = () => ac.abort(signal.reason);
    if (signal?.aborted) onStop();
    else signal?.addEventListener('abort', onStop, { once: true });
    try {
      const res = await fetch(`${apiBase}/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: ac.signal,
      });
      const data = await res.json();
      if (!data.ok) throw new Error(`telegram ${method} failed: ${data.error_code} ${data.description}`);
      return data.result;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onStop);
    }
  }

  async function send({ chatId, replyTo, text }) {
    const messageIds = [];
    try {
      for (const [i, chunk] of splitMessage(text).entries()) {
        const body = { chat_id: chatId, text: chunk };
        if (i === 0 && replyTo != null) {
          body.reply_parameters = { message_id: replyTo, allow_sending_without_reply: true };
        }
        const result = await limiter.schedule(String(chatId), () => call('sendMessage', body));
        messageIds.push(result.message_id);
      }
      return { ok: true, messageIds };
    } catch (err) {
      log('telegram send failed:', err.message);
      // Once part of the reply is in the chat, sending it again would post
      // that part twice: report it as sent, cut off.
      if (messageIds.length) return { ok: true, partial: true, messageIds };
      return { ok: false, messageIds };
    }
  }

  // Outgoing bot texts and reactions run in the background so that one
  // rate-limited chat never holds up reading updates for every other chat.
  // Per-chat order is kept by the limiter. `idle()` waits for them (tests).
  const pending = new Set();
  function background(promise) {
    const p = promise
      .catch((err) => log('telegram background send failed:', err.message))
      .finally(() => pending.delete(p));
    pending.add(p);
  }

  async function idle() {
    while (pending.size) await Promise.allSettled([...pending]);
  }

  // Join texts wait `joinDelayMs`: a bot added through a startgroup link gets
  // the join update and the /start message, and the join text must not land
  // in a chat the link has just bound. Each pending join counts in `pending`
  // so idle() waits for it; leaving the chat or stop() cancels it.
  const joins = new Map(); // chat id -> cancel()
  function scheduleJoin(chat) {
    joins.get(chat.id)?.();
    let cancel;
    const p = new Promise((resolve) => {
      const timer = setTimeout(() => {
        joins.delete(chat.id);
        if (!store.bindingFor(PLATFORM, chat.id)) {
          const code = format(claims.issue(PLATFORM, chat));
          background(send({ chatId: chat.id, replyTo: null, text: TEXT.joined(code, botUsername) }));
        }
        resolve();
      }, joinDelayMs);
      timer.unref?.();
      cancel = () => {
        clearTimeout(timer);
        joins.delete(chat.id);
        resolve();
      };
    }).finally(() => pending.delete(p));
    pending.add(p);
    joins.set(chat.id, cancel);
  }

  const codeText = (chat, text) => text(format(claims.issue(PLATFORM, chat)), botUsername);

  // Bot texts answer the message that triggered them.
  const say = (msg, text) => background(send({ chatId: msg.chat.id, replyTo: msg.message_id, text }));

  function linkFor(code, kind) {
    const param = kind === 'group' ? 'startgroup' : 'start';
    return `https://t.me/${botUsername}?${param}=${code}`;
  }

  function chatOf(msgChat, kind) {
    const title = kind === 'dm' ? personName(msgChat) : sanitizeName(msgChat.title);
    return { platform: PLATFORM, id: String(msgChat.id), kind, title };
  }

  const isBot = (user) =>
    Boolean(user) && (botId !== null ? user.id === botId : user.username?.toLowerCase() === botUsername.toLowerCase());

  function isMentioned(msg, kind) {
    if (kind === 'dm') return true;
    const handle = '@' + botUsername.toLowerCase();
    const byEntity = (msg.entities || []).some(
      (e) => e.type === 'mention' && msg.text.slice(e.offset, e.offset + e.length).toLowerCase() === handle,
    );
    return byEntity || isBot(msg.reply_to_message?.from);
  }

  function stripMention(text) {
    const u = escapeRe(botUsername);
    return text
      .replace(new RegExp(`^@${u}(?![A-Za-z0-9_])\\s*`, 'i'), '')
      .replace(new RegExp(`(^|\\s+)@${u}$`, 'i'), '');
  }

  function replyToOf(reply) {
    if (!reply) return null;
    return {
      messageId: reply.message_id,
      fromName: reply.from ? personName(reply.from) : sanitizeName(reply.sender_chat?.title),
      text: capText(String(reply.text ?? reply.caption ?? ''), REPLY_TEXT_MAX),
    };
  }

  // Remove a chat's binding and tell its session.
  function detach(sessionId, chat) {
    store.unbind(PLATFORM, chat.id);
    hub.drop(sessionId, PLATFORM, chat.id);
    hub.publish(sessionId, { type: 'unbound', chat });
  }

  async function handleStart(msg, kind, chat, code) {
    if (!code) {
      if (kind === 'dm') say(msg, TEXT.help(botUsername));
      return;
    }
    const used = store.useLink(code, kind);
    const session = used.error ? null : store.getSession(used.sessionId);
    if (!session || session.blocked) {
      say(msg, used.error === 'used' ? TEXT.used : used.error === 'expired' ? TEXT.expired : TEXT.invalid);
      return;
    }
    if (kind === 'dm') {
      const existing = store.bindingFor(PLATFORM, chat.id);
      if (existing && existing.sessionId !== session.id) detach(existing.sessionId, chat);
    }
    const bound = store.bind(PLATFORM, chat.id, session.id, { kind, title: chat.title });
    if (bound.error) {
      say(msg, TEXT.boundElsewhere);
      return;
    }
    claims.drop(PLATFORM, chat.id); // a code posted earlier must not take the chat away
    if (kind === 'group') {
      say(msg, TEXT.announce(session, botUsername));
      hub.publish(session.id, { type: 'bound', chat });
    } else {
      say(msg, TEXT.greet(session));
      hub.publish(session.id, { type: 'guest_joined', chat, from: { id: String(msg.from.id), name: personName(msg.from) } });
    }
  }

  async function react(msg) {
    try {
      await call('setMessageReaction', {
        chat_id: msg.chat.id,
        message_id: msg.message_id,
        reaction: [{ type: 'emoji', emoji: '👀' }],
      });
    } catch (err) {
      log('telegram reaction failed:', err.message);
    }
  }

  // When the "isn't answering" text was last sent per chat (in memory only).
  const idleNoticeAt = new Map();
  function idleNoticeDue(chatId) {
    const t = now();
    for (const [key, at] of idleNoticeAt) if (t - at >= IDLE_NOTICE_EVERY_MS) idleNoticeAt.delete(key);
    if (idleNoticeAt.has(chatId)) return false;
    idleNoticeAt.set(chatId, t);
    return true;
  }

  async function handleMessage(msg) {
    const kind = KINDS[msg.chat?.type];
    if (!kind || !msg.from || msg.from.is_bot || typeof msg.text !== 'string') return;
    const chat = chatOf(msg.chat, kind);

    const start = START.exec(msg.text);
    if (start || /^\/start(?:@\S+)?(?:\s|$)/.test(msg.text)) {
      const addressedTo = start?.[1];
      if (start && (!addressedTo || addressedTo.toLowerCase() === botUsername.toLowerCase())) {
        await handleStart(msg, kind, chat, start[2]);
      }
      return; // a /start command is never published as a message
    }

    // /help: always in a direct chat; in a group only when addressed to this bot. Never published.
    const help = HELP.exec(msg.text);
    if (help) {
      const to = help[1];
      if (to ? to.toLowerCase() === botUsername.toLowerCase() : kind === 'dm') say(msg, TEXT.help(botUsername));
      return;
    }

    // /connect: a code for the session to claim this group with. Never published.
    const connect = CONNECT.exec(msg.text);
    if (connect) {
      const to = connect[1];
      if (!to || to.toLowerCase() === botUsername.toLowerCase()) handleConnect(msg, kind, chat);
      return;
    }

    const mentioned = isMentioned(msg, kind);
    const binding = store.bindingFor(PLATFORM, chat.id);
    if (!binding) {
      if (mentioned) {
        if (store.wasBound(PLATFORM, chat.id)) say(msg, TEXT.disconnected);
        else if (kind === 'dm') say(msg, TEXT.help(botUsername));
        else if (codeReplyDue(chat.id)) say(msg, codeText(chat, TEXT.notConnected));
      }
      return;
    }
    const session = store.getSession(binding.sessionId);
    if (!session || session.blocked) return;

    const online = hub.isOnline(session.id);
    const missed = mentioned && !online;
    hub.publish(session.id, {
      type: 'message',
      chat,
      from: { id: String(msg.from.id), name: personName(msg.from) },
      text: stripMention(msg.text),
      messageId: msg.message_id,
      replyTo: replyToOf(msg.reply_to_message),
      mentioned,
      missed,
      ts: msg.date * 1000,
    });
    if (!mentioned) return;
    if (!online) say(msg, TEXT.offline(session));
    // Online but nobody has waited for questions in a while: the question is
    // queued all the same, and the guest is told so (once per chat per 10 min).
    else if (hub.idleFor(session.id) > IDLE_NOTICE_SEC && idleNoticeDue(chat.id)) say(msg, TEXT.idle(session));
    else background(react(msg));
  }

  // Code and already-connected replies: at most one per chat per minute, so a
  // member repeating /connect (or mentions) cannot queue up bot replies.
  const codeReplyAt = new Map();
  function codeReplyDue(chatId) {
    const t = now();
    for (const [key, at] of codeReplyAt) if (t - at >= CODE_REPLY_EVERY_MS) codeReplyAt.delete(key);
    if (codeReplyAt.has(chatId)) return false;
    codeReplyAt.set(chatId, t);
    return true;
  }

  function handleConnect(msg, kind, chat) {
    if (kind === 'dm') {
      say(msg, TEXT.connectInGroup);
      return;
    }
    const binding = store.bindingFor(PLATFORM, chat.id);
    const session = binding ? store.getSession(binding.sessionId) : null;
    if (session?.blocked) return; // a blocked session's chats get no reply at all
    if (!codeReplyDue(chat.id)) return;
    say(msg, session ? TEXT.alreadyConnected(session) : codeText(chat, TEXT.connectCode));
  }

  function handleMemberUpdate(update) {
    const kind = KINDS[update.chat?.type];
    const status = update.new_chat_member?.status;
    if (!kind) return;
    const chat = chatOf(update.chat, kind);
    if (OUTSIDE.has(status)) {
      joins.get(chat.id)?.();
      claims.drop(PLATFORM, chat.id);
      const binding = store.bindingFor(PLATFORM, chat.id);
      if (binding) detach(binding.sessionId, chat);
      return;
    }
    const before = update.old_chat_member?.status;
    if (kind === 'group' && JOINED.has(status) && (before === undefined || OUTSIDE.has(before))) scheduleJoin(chat);
  }

  // After a session claimed a chat with a code (see the server).
  function announce(chat, session) {
    background(send({ chatId: chat.id, replyTo: null, text: TEXT.announce(session, botUsername) }));
  }

  async function handleUpdate(update) {
    if (update.message) await handleMessage(update.message);
    else if (update.my_chat_member) handleMemberUpdate(update.my_chat_member);
  }

  async function pollLoop() {
    let offset = 0;
    let backoff = BACKOFF_MIN_MS;
    while (running) {
      try {
        controller = new AbortController();
        const updates = await call(
          'getUpdates',
          { offset, timeout: POLL_TIMEOUT_SEC, allowed_updates: ['message', 'my_chat_member'] },
          controller.signal,
        );
        backoff = BACKOFF_MIN_MS;
        for (const update of updates) {
          if (!running) break;
          if (!Number.isInteger(update?.update_id)) {
            log('telegram update without update_id skipped');
            continue;
          }
          offset = Math.max(offset, update.update_id + 1);
          try {
            await handleUpdate(update);
          } catch (err) {
            log('telegram update failed:', err.message);
          }
        }
      } catch (err) {
        if (!running) break;
        log(`telegram getUpdates failed, retrying in ${backoff}ms:`, err.message);
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, backoff);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        wake = null;
        backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
      }
    }
  }

  async function start() {
    if (running) return;
    const me = await call('getMe', {});
    botId = me.id;
    botUsername = me.username || botUsername;
    running = true;
    loop = pollLoop();
  }

  async function stop() {
    running = false;
    for (const cancel of [...joins.values()]) cancel();
    controller?.abort();
    wake?.();
    await loop;
    loop = null;
  }

  return { start, stop, handleUpdate, send, linkFor, announce, idle, botName: () => botUsername };
}

module.exports = { createTelegram };
