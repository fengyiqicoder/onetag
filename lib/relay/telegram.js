'use strict';

const { splitMessage, sanitizeName } = require('../shared/text');
const { pickLang, textsFor, capText } = require('./texts');
const { createClaims, format } = require('./claims');
const { SEND_RETRY_DELAYS_MS, neverSent, describe, pause, unrefSleep } = require('../shared/retry');

const PLATFORM = 'telegram';
const POLL_TIMEOUT_SEC = 25;
const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 30000;
const GET_UPDATES_TIMEOUT_MS = 35000; // the long poll itself holds for 25 s
const CALL_TIMEOUT_MS = 15000;
const IDLE_NOTICE_SEC = 600; // nobody has waited for questions this long
const IDLE_NOTICE_EVERY_MS = 10 * 60 * 1000; // per chat
const CODE_REPLY_EVERY_MS = 60 * 1000; // per chat
const REFUSAL_EVERY_MS = 60 * 1000; // per chat
const ADMIN_CACHE_MS = 60 * 1000; // per chat and user
const ADMIN_FAIL_CACHE_MS = 10 * 1000; // a failed lookup, per chat and user
const MEMBER_TIMEOUT_MS = 3000; // getChatMember holds up the update loop
const ADMINS = new Set(['creator', 'administrator']);
const REPLY_TEXT_MAX = 2000;
const TELEGRAM_SERVICE_ID = 777000; // the sender of a linked channel's automatic forwards

const KINDS = { private: 'dm', group: 'group', supergroup: 'group' };
const START = /^\/start(?:@(\S+))?(?:\s+(\S+))?\s*$/;
const HELP = /^\/help(?:@(\S+))?\s*$/;
const CONNECT = /^\/connect(?:@(\S+))?\s*$/;
const DISCONNECT = /^\/disconnect(?:@(\S+))?\s*$/;
const MENTIONS = /^\/mentions(?:@(\S+))?\s*$/;
const JOINED = new Set(['member', 'administrator']);
const OUTSIDE = new Set(['left', 'kicked']);
const JOIN_DELAY_MS = 2000;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Methods tried again after a 5xx or a connection that could not be made.
const RETRIED = new Set(['sendMessage']);

function personName(user) {
  const full = [user.first_name, user.last_name].filter(Boolean).join(' ');
  return sanitizeName(full || user.username);
}

// The language for a person's texts: their Telegram language_code; someone
// without one (an admin posting anonymously) gets the chat's remembered one.
function langOf(store, user, chatId) {
  const code = user?.language_code;
  return typeof code === 'string' && code ? pickLang(code) : store.chatLang(PLATFORM, chatId);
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
  memberTimeoutMs = MEMBER_TIMEOUT_MS,
  sleep = unrefSleep, // the pause between attempts of a send
  sendRetryDelaysMs = SEND_RETRY_DELAYS_MS,
}) {
  let botId = null;
  let botUsername = username;
  let running = false;
  let loop = null;
  let controller = null;
  let wake = null; // resolves the current backoff sleep early on stop()
  let stopping = new AbortController(); // aborted by stop(): cuts off admin lookups

  // Every API call is cut off after its time limit (a dead connection would
  // otherwise hang it for minutes) or when `signal` (stop) aborts.
  // A bot message (RETRIED) that got a 5xx, or whose connection could not be
  // made, is sent again after each of `sendRetryDelaysMs`; see shared/retry.
  // No attempt starts and no pause runs on once stop() has run.
  async function call(method, body, signal, timeoutMs) {
    const delays = RETRIED.has(method) ? sendRetryDelaysMs : [];
    for (let attempt = 0; ; attempt++) {
      let failure;
      try {
        const last = attempt >= delays.length || stopping.signal.aborted;
        return await callOnce(method, body, signal, timeoutMs, last);
      } catch (err) {
        if (!err?.retry) {
          if (attempt > 0) log(`telegram ${method} gave up after ${attempt + 1} attempts`);
          throw err;
        }
        failure = err;
      }
      log(`telegram ${method} failed (${describe(failure)}), retrying in ${delays[attempt]} ms`);
      if (!(await pause(sleep, delays[attempt], stopping.signal))) {
        log(`telegram ${method} gave up after ${attempt + 1} attempts: stopping`);
        throw failure;
      }
    }
  }

  // One attempt. Unless it is the `last`, a failure worth another attempt is
  // thrown with `retry: true`.
  async function callOnce(method, body, signal, timeoutMs, last) {
    const limit = timeoutMs ?? (method === 'getUpdates' ? getUpdatesTimeoutMs : callTimeoutMs);
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error(`telegram ${method} timed out after ${limit} ms`)), limit);
    const onStop = () => ac.abort(signal.reason);
    if (signal?.aborted) onStop();
    else signal?.addEventListener('abort', onStop, { once: true });
    try {
      let res;
      try {
        res = await fetch(`${apiBase}/bot${token}/${method}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: ac.signal,
        });
      } catch (err) {
        if (!last && !ac.signal.aborted && neverSent(err)) {
          throw Object.assign(new Error(String(err?.message ?? err), { cause: err }), { retry: true });
        }
        throw err;
      }
      if (!last && res.status >= 500) {
        await res.body?.cancel().catch(() => {});
        throw Object.assign(new Error(`HTTP ${res.status}`), { retry: true });
      }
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
      log('telegram send failed:', describe(err));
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
      .catch((err) => log('telegram background send failed:', describe(err)))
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
  function scheduleJoin(chat, lang) {
    joins.get(chat.id)?.();
    let cancel;
    const p = new Promise((resolve) => {
      const timer = setTimeout(() => {
        joins.delete(chat.id);
        if (!store.bindingFor(PLATFORM, chat.id)) {
          const code = format(claims.issue(PLATFORM, chat));
          store.setChatLang(PLATFORM, chat.id, lang);
          background(send({ chatId: chat.id, replyTo: null, text: textsFor(lang).TEXT.joined(code, botUsername) }));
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

  // A code text in `lang`; the chat remembers the language for later texts.
  const codeText = (chat, key, lang) => {
    store.setChatLang(PLATFORM, chat.id, lang);
    return textsFor(lang).TEXT[key](format(claims.issue(PLATFORM, chat)), botUsername);
  };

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

  async function handleStart(msg, kind, chat, code, TEXT) {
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
    if (!kind) return;
    if (kind === 'group') migrate(msg);
    if (!msg.from) return;
    // An admin posting anonymously: the message comes from GroupAnonymousBot
    // with the group itself as sender_chat.
    const anon = kind === 'group' && msg.sender_chat?.id === msg.chat.id;
    if ((msg.from.is_bot && !anon) || typeof msg.text !== 'string') return;
    const chat = chatOf(msg.chat, kind);
    const lang = langOf(store, msg.from, chat.id);
    const { TEXT } = textsFor(lang);

    const start = START.exec(msg.text);
    if (start || /^\/start(?:@\S+)?(?:\s|$)/.test(msg.text)) {
      const addressedTo = start?.[1];
      if (start && (!addressedTo || addressedTo.toLowerCase() === botUsername.toLowerCase())) {
        await handleStart(msg, kind, chat, start[2], TEXT);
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
      if (!to || to.toLowerCase() === botUsername.toLowerCase()) await handleConnect(msg, kind, chat, anon, lang);
      return;
    }

    // /disconnect: unbind this chat from its session. Never published.
    const disconnect = DISCONNECT.exec(msg.text);
    if (disconnect) {
      const to = disconnect[1];
      if (!to || to.toLowerCase() === botUsername.toLowerCase()) await handleDisconnect(msg, kind, chat, anon, TEXT);
      return;
    }

    // /mentions: toggle "mentions only" for this group. Never published.
    const mentions = MENTIONS.exec(msg.text);
    if (mentions) {
      const to = mentions[1];
      if (!to || to.toLowerCase() === botUsername.toLowerCase()) await handleMentions(msg, kind, chat, anon, TEXT);
      return;
    }

    const mentioned = isMentioned(msg, kind);
    const binding = store.bindingFor(PLATFORM, chat.id);
    if (!binding) {
      if (mentioned) {
        if (store.wasBound(PLATFORM, chat.id)) say(msg, TEXT.disconnected);
        else if (kind === 'dm') say(msg, TEXT.help(botUsername));
        else await offerCode(msg, chat, 'notConnected', anon, lang);
      }
      return;
    }
    if (anon) return; // anonymous posts were never published; they only get codes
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
    if (!mentioned) {
      // Offered to the session, which answers only if it is meant for it.
      // Another bot's command is not. No reaction, no bot text, whatever the
      // hub decides.
      // Nor is a channel post Telegram forwards into its linked group.
      const autoForward = msg.is_automatic_forward === true || msg.from.id === TELEGRAM_SERVICE_ID;
      if (kind === 'group' && !autoForward && !msg.text.startsWith('/') && !store.mentionsOnly(PLATFORM, chat.id)) {
        hub.overhear(session.id, chat, msg.message_id);
      }
      return;
    }
    if (!online) say(msg, TEXT.offline(session));
    // Online but nobody has waited for questions in a while: the question is
    // queued all the same, and the guest is told so (once per chat per 10 min).
    else if (hub.idleFor(session.id) > IDLE_NOTICE_SEC && idleNoticeDue(chat.id)) say(msg, TEXT.idle(session));
    else background(react(msg));
  }

  // At most one reply per chat per `everyMs` from each throttle (in memory).
  // `due.open(chatId)` asks without using up the reply.
  function throttle(everyMs) {
    const sentAt = new Map();
    const open = (chatId) => {
      const t = now();
      for (const [key, at] of sentAt) if (t - at >= everyMs) sentAt.delete(key);
      return !sentAt.has(chatId);
    };
    const due = (chatId) => {
      if (!open(chatId)) return false;
      sentAt.set(chatId, now());
      return true;
    };
    due.open = open;
    return due;
  }
  // Code and already-connected replies, so a member repeating /connect (or
  // mentions) cannot queue up bot replies. Refusals and "isn't connected"
  // have their own throttle, so a member's refused /connect never uses up the
  // reply an admin is about to ask for.
  const codeReplyDue = throttle(CODE_REPLY_EVERY_MS);
  const refusalDue = throttle(REFUSAL_EVERY_MS);

  // Group admins by chat and user, cached so a busy group cannot make the bot
  // call getChatMember for every message: an answer for 60 s, a failure
  // (error or timeout) for 10 s. The lookup runs in the update loop, so it
  // has a short time limit and stop() cuts it off.
  const adminCache = new Map(); // 'chatId:userId' -> { until, admin }
  async function isAdmin(chatId, userId) {
    for (const [key, entry] of adminCache) if (now() >= entry.until) adminCache.delete(key);
    const key = `${chatId}:${userId}`;
    const cached = adminCache.get(key);
    if (cached) return cached.admin;
    let admin = false;
    let keepMs = ADMIN_CACHE_MS;
    try {
      const member = await call('getChatMember', { chat_id: chatId, user_id: userId }, stopping.signal, memberTimeoutMs);
      admin = ADMINS.has(member?.status);
    } catch (err) {
      keepMs = ADMIN_FAIL_CACHE_MS;
      const text = String(err?.message ?? err);
      log(text.startsWith('telegram getChatMember') ? text : `telegram getChatMember failed: ${text}`);
    }
    adminCache.set(key, { until: now() + keepMs, admin });
    return admin;
  }

  // Privileged without a lookup: the person who added the bot, or an admin
  // posting anonymously. Not privileged without a lookup: a post sent in the
  // name of another chat (a linked channel). Otherwise: a group admin; if the
  // lookup fails, not privileged.
  function knownPrivilege(chat, msg, anon) {
    if (anon || store.adderOf(PLATFORM, chat.id) === String(msg.from.id)) return true;
    if (msg.sender_chat) return false;
    return null;
  }

  async function isPrivileged(chat, msg, anon) {
    return knownPrivilege(chat, msg, anon) ?? isAdmin(chat.id, msg.from.id);
  }

  // A code for a privileged user; a refusal for anyone else. When neither
  // reply could be sent now, nobody is looked up.
  async function offerCode(msg, chat, key, anon, lang) {
    const known = knownPrivilege(chat, msg, anon);
    if (known === null && !codeReplyDue.open(chat.id) && !refusalDue.open(chat.id)) return;
    if (known ?? (await isAdmin(chat.id, msg.from.id))) {
      if (codeReplyDue(chat.id)) say(msg, codeText(chat, key, lang));
    } else if (refusalDue(chat.id)) say(msg, textsFor(lang).TEXT.noCode);
  }

  // A group upgraded to a supergroup gets a new id: the service messages in
  // the old chat (migrate_to_chat_id) and the new one (migrate_from_chat_id)
  // both move the adder record and the chat language. Bindings are not moved.
  function migrate(msg) {
    const move = (from, to) => {
      store.moveAdder(PLATFORM, from, to);
      store.moveChatLang(PLATFORM, from, to);
    };
    if (msg.migrate_to_chat_id != null) move(msg.chat.id, msg.migrate_to_chat_id);
    if (msg.migrate_from_chat_id != null) move(msg.migrate_from_chat_id, msg.chat.id);
  }

  async function handleConnect(msg, kind, chat, anon, lang) {
    const { TEXT } = textsFor(lang);
    if (kind === 'dm') {
      say(msg, TEXT.connectInGroup);
      return;
    }
    const binding = store.bindingFor(PLATFORM, chat.id);
    const session = binding ? store.getSession(binding.sessionId) : null;
    if (session?.blocked) return; // a blocked session's chats get no reply at all
    if (session) {
      if (codeReplyDue(chat.id)) say(msg, TEXT.alreadyConnected(session));
      return;
    }
    await offerCode(msg, chat, 'connectCode', anon, lang);
  }

  // In a group: the adder or an admin unbinds it, as `onetag unlink` does. In
  // a direct chat the only person there is the guest, who may end it.
  async function handleDisconnect(msg, kind, chat, anon, TEXT) {
    const binding = store.bindingFor(PLATFORM, chat.id);
    if (!binding) {
      if (kind === 'dm') say(msg, TEXT.notBound);
      else if (refusalDue(chat.id)) say(msg, TEXT.notBound);
      return;
    }
    if (store.getSession(binding.sessionId)?.blocked) return; // no reply at all
    if (kind === 'group' && !(await isPrivileged(chat, msg, anon))) {
      if (refusalDue(chat.id)) say(msg, TEXT.noDisconnect);
      return;
    }
    claims.drop(PLATFORM, chat.id);
    detach(binding.sessionId, chat);
    say(msg, kind === 'dm' ? TEXT.disconnectDoneDm : TEXT.disconnectDone);
  }

  // In a group: the adder or an admin switches "mentions only" on or off, the
  // same people who may disconnect it. A direct chat has nothing to switch.
  async function handleMentions(msg, kind, chat, anon, TEXT) {
    if (kind === 'dm') return;
    const binding = store.bindingFor(PLATFORM, chat.id);
    if (!binding) {
      if (refusalDue(chat.id)) say(msg, TEXT.notBound);
      return;
    }
    if (store.getSession(binding.sessionId)?.blocked) return; // no reply at all
    if (!(await isPrivileged(chat, msg, anon))) {
      if (refusalDue(chat.id)) say(msg, TEXT.noMentions);
      return;
    }
    const on = !store.mentionsOnly(PLATFORM, chat.id);
    store.setMentionsOnly(PLATFORM, chat.id, on);
    if (on) hub.forget(binding.sessionId, chat);
    const back = '/mentions@' + botUsername;
    say(msg, on ? TEXT.mentionsOnly(back) : TEXT.listening(back));
  }

  function handleMemberUpdate(update) {
    const kind = KINDS[update.chat?.type];
    const status = update.new_chat_member?.status;
    if (!kind) return;
    const chat = chatOf(update.chat, kind);
    if (OUTSIDE.has(status)) {
      joins.get(chat.id)?.();
      claims.drop(PLATFORM, chat.id);
      if (kind === 'group') {
        store.forgetAdder(PLATFORM, chat.id);
        store.forgetChatLang(PLATFORM, chat.id);
      }
      const binding = store.bindingFor(PLATFORM, chat.id);
      if (binding) detach(binding.sessionId, chat);
      return;
    }
    const before = update.old_chat_member?.status;
    if (kind === 'group' && JOINED.has(status) && (before === undefined || OUTSIDE.has(before))) {
      // Only the user id is kept: it decides who may get a code or disconnect.
      if (update.from && !update.from.is_bot) store.setAdder(PLATFORM, chat.id, update.from.id);
      scheduleJoin(chat, langOf(store, update.from, chat.id));
    }
  }

  // After a session claimed a chat with a code (see the server). Nobody
  // triggered it: the chat's remembered language.
  function announce(chat, session) {
    const { TEXT } = textsFor(store.chatLang(PLATFORM, chat.id));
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
    if (stopping.signal.aborted) stopping = new AbortController();
    loop = pollLoop();
  }

  async function stop() {
    running = false;
    for (const cancel of [...joins.values()]) cancel();
    controller?.abort();
    stopping.abort(new Error('telegram stopped'));
    wake?.();
    await loop;
    loop = null;
  }

  return { start, stop, handleUpdate, send, linkFor, announce, idle, botName: () => botUsername };
}

module.exports = { createTelegram };
