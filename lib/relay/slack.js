'use strict';

const crypto = require('node:crypto');
const { splitMessage, sanitizeName } = require('../shared/text');
const { pickLang, textsFor, capText } = require('./texts');
const { createClaims, format } = require('./claims');
const { createSlackApi } = require('./slack-api');
const { describe } = require('../shared/retry');

const PLATFORM = 'slack';
const BOT_NAME = 'OneTagAi';
const SCOPES = 'channels:history,groups:history,im:history,chat:write,reactions:write,users:read,channels:read,groups:read';
const MESSAGE_MAX = 4000; // per posted message; markdown_text takes up to 12,000
const TEXT_MAX = 4096; // incoming text, like Telegram's message limit
const BACKFILL_LIMIT = 15; // non-Marketplace apps: at most 15 per call, 1 call a minute
const EVENT_BODY_MAX = 256 * 1024;
const SIGNATURE_WINDOW_SEC = 5 * 60;
const STATE_TTL_MS = 10 * 60 * 1000; // an install link's state
const EVENTS_SEEN_MAX = 10000; // event ids remembered against Slack's retries
const THREADS_MAX = 10000; // threads the bot posted in
const THREAD_OF_MAX = 10000; // message ts -> its thread ts
const CHANNELS_MAX = 5000; // cached channel names
const USERS_MAX = 20000; // cached display names and locales
const ADMIN_RECHECK_MS = 5 * 60 * 1000; // a cached admin flag older than this is looked up again to switch "mentions only"
const LOOKUPS_PER_MESSAGE = 5; // users.info calls for one message, author included
const FAILED_LOOKUP_MS = 10 * 60 * 1000; // a failed name lookup is not tried again for this long
const SHARED_NOTICE_EVERY_MS = 10 * 60 * 1000; // per channel
const USED_STATES_MAX = 10000; // install states used and not yet expired
const GONE_RETRY_MS = [60e3, 5 * 60e3, 30 * 60e3]; // auth.test asked again after uninstall events
const IDLE_NOTICE_SEC = 600; // nobody has waited for questions this long
const IDLE_NOTICE_EVERY_MS = 10 * 60 * 1000; // per channel
const NOTICE_EVERY_MS = 60 * 1000; // offline, codes and unbound-dm texts, per channel
const OUT_QUEUE_MAX = 20; // bot messages waiting per channel
const MUTE_MS = 10 * 60 * 1000; // no bot notices or reactions after a refusal, per channel

const ID = /^[A-Z0-9]{2,20}$/;
const CHAT_ID = /^([A-Z0-9]{2,20})-([A-Z0-9]{2,20})$/;
const TS = /^\d{1,20}\.\d{1,9}$/;
const CONNECT = /^connect\s+([0-9a-f]{32})$/i;
// "@OneTagAi mentions only" / "@OneTagAi listen": the "mentions only" toggle.
const TOGGLE = /^(mentions only|listen)[.!]?$/i;
const KINDS = { channel: 'group', group: 'group', im: 'dm' };
const SUBTYPES = new Set(['thread_broadcast', 'file_share']); // plain messages with text
const UNINSTALLED = new Set(['invalid_auth', 'account_inactive', 'token_revoked']);
const GONE = new Set(['not_in_channel', 'channel_not_found']);
const REFUSED = new Set([
  'restricted_action',
  'restricted_action_read_only_channel',
  'restricted_action_thread_only_channel',
  'restricted_action_non_threadable_channel',
  'is_archived',
  'ekm_access_denied',
]);

class DroppedError extends Error {
  constructor() {
    super('queue full');
    this.dropped = true;
  }
}
const linkError = (error) => (error === 'used' || error === 'expired' ? error : 'invalid');

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// A ts as one comparable number: seconds and up to 9 fraction digits.
function tsValue(ts) {
  const [sec, frac = ''] = String(ts).split('.');
  return BigInt(sec + frac.padEnd(9, '0'));
}

function bounded(map, key, value, max) {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value);
}

// The parts of an incoming text that are code: Slack does not make a mention
// inside them, so nothing there can address the bot.
const withoutCode = (text) => text.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ');

// Text split into [outside, code, outside, code, ...]: fenced blocks and
// inline code spans at the odd positions. A backtick after an odd number of
// backslashes is escaped and opens nothing.
const CODE = /((?<=(?:^|[^\\])(?:\\\\)*)```[\s\S]*?```|(?<=(?:^|[^\\])(?:\\\\)*)`[^`\n]*`)/;
const splitCode = (text) => String(text).split(CODE);

// Inside code only the sequences Slack turns into a ping are broken:
// <!here>, <!channel>, <!everyone>, <!subteam^...>, <@U...>, <@W...> and
// <#C...>. Everything else (<!DOCTYPE html>, <!-- -->) stays byte for byte.
const codePings = (part) =>
  part.replace(/<(?=!(?:here|channel|everyone|subteam)\b)/gi, '<\u2060').replace(/<(?=@[UW][A-Z0-9]|#C[A-Z0-9])/g, '<\u2060');

// The agent writes Markdown, which chat.postMessage takes as `markdown_text`.
// Outside code, Slack's own control sequences (<!here>, <@U123>, <#C123>)
// and @here-style words are broken with a word joiner, so an answer never
// pings anyone; in code only the ping sequences are broken.
function outgoing(text) {
  return splitCode(text)
    .map((part, i) =>
      i % 2 ? codePings(part) : part.replace(/<([!@#])/g, '<\u2060$1').replace(/@(here|channel|everyone)\b/gi, '@\u2060$1'),
    )
    .join('');
}

// Plain-text mode (`text`, Slack mrkdwn): &, < and > escaped everywhere, so
// nothing can be a mention or a link of Slack's; outside code, **bold**
// becomes *bold* and [label](url) a Slack link.
function plainOutgoing(text) {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return splitCode(text)
    .map((part, i) =>
      i % 2
        ? esc(part)
        : esc(part)
            .replace(/\*\*([^*\n]+)\*\*/g, '*$1*')
            .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s()<>|]+)\)/g, (w, label, url) => `<${url}|${label.replace(/\|/g, '/')}>`),
    )
    .join('');
}

// The Slack side of the relay: one app installed per workspace (OAuth v2),
// events by signed HTTPS POST, the Web API with each workspace's bot token.
// Chat ids are `<team id>-<channel id>`, message ids are Slack ts strings.
// Chat content passes through memory only; nothing here touches disk.
function createSlack({
  clientId,
  clientSecret,
  signingSecret,
  publicUrl,
  store,
  hub,
  limiter,
  claims = createClaims(),
  fetch = globalThis.fetch,
  now = Date.now,
  log = (...args) => console.error(...args),
  apiBase = 'https://slack.com/api',
  authorizeUrl = 'https://slack.com/oauth/v2/authorize',
  botName = BOT_NAME,
  plainText = false, // send `text` (escaped mrkdwn) instead of `markdown_text`
  api,
  maxUsedStates = USED_STATES_MAX,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  api = api || createSlackApi({ apiBase, fetch, log });
  const base = String(publicUrl).replace(/\/+$/, '');
  const installUrl = `${base}/slack/install`;
  const redirectUri = `${base}/slack/oauth`;
  let stopping = new AbortController(); // aborted by stop(): no more send retries
  let lifecycle = 'starting'; // 'ready' once started: there is no connection to keep

  // Install states are signed, not stored: an install request cannot push
  // anyone else's state out. Used ones are remembered until they expire.
  const stateKey = crypto.createHmac('sha256', String(clientSecret)).update('onetag-slack-state').digest();
  const usedStates = new Map(); // signed body of a used state -> expires at
  const seenEvents = new Map(); // event id -> true, oldest first
  const botThreads = new Map(); // `${chatId}:${thread ts}` -> true
  const threadOf = new Map(); // `${chatId}:${ts}` -> thread ts
  const channels = new Map(); // `${teamId}:${channelId}` -> name
  const users = new Map(); // `${teamId}:${userId}` -> { name, locale, admin }
  const lookups = new Map(); // in-flight lookups by the same keys
  const backfilled = new Map(); // chatId -> { upTo: BigInt, ids: Set }

  // ---- background work -------------------------------------------------------

  const pending = new Set();
  function track(promise) {
    const p = Promise.resolve(promise)
      .catch((err) => log('slack background work failed:', err.message))
      .finally(() => pending.delete(p));
    pending.add(p);
    return p;
  }

  async function idle() {
    while (pending.size) await Promise.allSettled([...pending]);
  }

  // Work for one chat runs in arrival order; chats never wait on each other.
  const chains = new Map();
  function inChat(id, fn) {
    const prev = chains.get(id) || Promise.resolve();
    const run = prev.then(fn).catch((err) => log('slack event failed:', err.message));
    chains.set(id, run);
    run.then(() => {
      if (chains.get(id) === run) chains.delete(id);
    });
    track(run);
    return run;
  }

  // ---- ids -------------------------------------------------------------------

  const chatIdOf = (teamId, channel) => `${teamId}-${channel}`;
  function parseChatId(chatId) {
    const m = CHAT_ID.exec(String(chatId));
    return m ? { teamId: m[1], channel: m[2] } : null;
  }

  // ---- workspaces ------------------------------------------------------------

  // The app is gone from a workspace (uninstalled, token revoked or refused):
  // forget its token and caches, unbind its chats and tell their sessions.
  function removeTeam(teamId, why) {
    const removed = store.removeSlackTeam(teamId);
    log(`slack workspace ${teamId} removed (${why}); ${removed.length} chat(s) unbound`);
    for (const b of removed) {
      noteGone(b.chatId);
      hub.drop(b.sessionId, PLATFORM, b.chatId);
      hub.publish(b.sessionId, { type: 'unbound', chat: { platform: PLATFORM, id: b.chatId, kind: b.kind, title: b.title } });
    }
    const prefix = `${teamId}:`;
    for (const map of [channels, users]) for (const key of [...map.keys()]) if (key.startsWith(prefix)) map.delete(key);
  }

  // A Web API failure that means the token no longer works removes the
  // workspace, unless a reinstall has stored a new token meanwhile.
  function checkToken(teamId, token, err) {
    if (err && UNINSTALLED.has(err.code) && store.slackTeam(teamId)?.botToken === token) removeTeam(teamId, err.code);
  }

  async function callFor(teamId, method, body, options = {}) {
    const team = store.slackTeam(teamId);
    if (!team) throw Object.assign(new Error(`slack workspace ${teamId} is not installed`), { code: 'not_installed' });
    try {
      return await api.call(method, body, { ...options, token: team.botToken });
    } catch (err) {
      checkToken(teamId, team.botToken, err);
      throw err;
    }
  }

  // Slack says the app was uninstalled or its token revoked. A reinstall may
  // already have replaced the token, so the stored one is asked first: only
  // an auth error removes the workspace. Any other failure is asked again
  // after 1, 5 and 30 minutes; the first success or auth error settles it.
  const goneRetries = new Map(); // teamId -> timer
  function cancelGoneRetry(teamId) {
    const timer = goneRetries.get(teamId);
    if (timer) clearTimer(timer);
    goneRetries.delete(teamId);
  }

  async function confirmGone(teamId, why, attempt = 0) {
    cancelGoneRetry(teamId);
    const team = store.slackTeam(teamId);
    if (!team || lifecycle === 'stopped') return;
    try {
      await api.call('auth.test', {}, { token: team.botToken, retries: 0 });
      log(`slack workspace ${teamId}: ${why}, but its token still works; kept`);
    } catch (err) {
      if (UNINSTALLED.has(err.code)) return checkToken(teamId, team.botToken, err);
      const wait = GONE_RETRY_MS[attempt];
      log(`slack workspace ${teamId}: ${why}, auth.test failed (${err.code || 'error'}); kept${wait ? ', asking again later' : ''}`);
      if (!wait || lifecycle === 'stopped') return;
      const timer = setTimer(() => {
        if (goneRetries.get(teamId) !== timer) return;
        goneRetries.delete(teamId);
        inChat(`team:${teamId}`, () => confirmGone(teamId, why, attempt + 1));
      }, wait);
      timer?.unref?.();
      goneRetries.set(teamId, timer);
    }
  }

  // At start every stored workspace is asked once, one at a time, in the
  // background; a dead token removes its workspace.
  async function checkAllTeams() {
    for (const teamId of store.slackTeams()) {
      if (lifecycle === 'stopped') return;
      await inChat(`team:${teamId}`, async () => {
        const team = store.slackTeam(teamId);
        if (!team || lifecycle === 'stopped') return;
        try {
          await api.call('auth.test', {}, { token: team.botToken, retries: 0 });
        } catch (err) {
          if (UNINSTALLED.has(err.code)) checkToken(teamId, team.botToken, err);
          else log(`slack workspace ${teamId}: start check failed (${err.code || 'error'}); kept`);
        }
      });
    }
  }

  // ---- names -----------------------------------------------------------------

  function lookup(key, fn) {
    if (!lookups.has(key)) lookups.set(key, Promise.resolve().then(fn).finally(() => lookups.delete(key)));
    return lookups.get(key);
  }

  // A cached value (a channel name, a user's { name, locale }), null for a
  // lookup that failed in the last 10 minutes, undefined when it is not known.
  function cached(map, key) {
    if (!map.has(key)) return undefined;
    const v = map.get(key);
    if (typeof v === 'string' || !Object.hasOwn(v, 'failedUntil')) return v;
    if (now() < v.failedUntil) return null;
    map.delete(key);
    return undefined;
  }

  // A person's name and locale: cached, else one users.info (no waiting on
  // a rate limit); null when it cannot be had. `budget` ({ left }) caps the
  // lookups one message may cause.
  async function userInfo(teamId, userId, budget = null) {
    const key = `${teamId}:${userId}`;
    const hit = cached(users, key);
    if (hit !== undefined) return hit;
    if (budget) {
      if (budget.left <= 0) return null;
      budget.left--;
    }
    try {
      return await lookup(key, async () => {
        const { user } = await callFor(teamId, 'users.info', { user: userId, include_locale: true }, { retries: 0 });
        const p = (user && user.profile) || {};
        const name = sanitizeName(p.display_name || user?.real_name || p.real_name || user?.name);
        const info = {
          name,
          locale: typeof user?.locale === 'string' ? user.locale : null,
          // A workspace admin or owner may switch a channel to "mentions only".
          admin: Boolean(user?.is_admin || user?.is_owner || user?.is_primary_owner),
          at: now(), // when `admin` was looked up
        };
        bounded(users, key, info, USERS_MAX);
        return info;
      });
    } catch (err) {
      bounded(users, key, { failedUntil: now() + FAILED_LOOKUP_MS }, USERS_MAX);
      log(`slack users.info failed:`, err.message);
      return null;
    }
  }

  async function userName(teamId, userId, budget = null) {
    return (await userInfo(teamId, userId, budget))?.name ?? null;
  }

  // The language for a person's texts (their Slack locale; English without one).
  async function userLang(teamId, userId, budget = null) {
    return pickLang((await userInfo(teamId, userId, budget))?.locale);
  }

  async function channelName(teamId, channel) {
    const key = `${teamId}:${channel}`;
    const hit = cached(channels, key);
    if (hit !== undefined) return hit ?? channel;
    try {
      return await lookup(key, async () => {
        const res = await callFor(teamId, 'conversations.info', { channel }, { retries: 0 });
        const name = String(res.channel?.name || channel);
        bounded(channels, key, name, CHANNELS_MAX);
        return name;
      });
    } catch (err) {
      bounded(channels, key, { failedUntil: now() + FAILED_LOOKUP_MS }, CHANNELS_MAX);
      log(`slack conversations.info failed:`, err.message);
      return channel;
    }
  }

  async function groupTitle(teamId, team, channel) {
    return sanitizeName(`${team.name} #${await channelName(teamId, channel)}`);
  }

  // ---- sending -----------------------------------------------------------------

  const outQueues = new Map(); // chatId -> { waiting: [], running }
  function enqueueOut(chatId, notice, run) {
    return new Promise((resolve, reject) => {
      let q = outQueues.get(chatId);
      if (!q) outQueues.set(chatId, (q = { waiting: [], running: false }));
      if (q.waiting.length >= OUT_QUEUE_MAX) {
        const i = q.waiting.findIndex((item) => item.notice);
        if (i !== -1) q.waiting.splice(i, 1)[0].reject(new DroppedError());
        else if (notice) {
          reject(new DroppedError());
          return;
        }
      }
      q.waiting.push({ notice, run, resolve, reject });
      pump(chatId, q);
    });
  }

  async function pump(chatId, q) {
    if (q.running) return;
    q.running = true;
    while (q.waiting.length) {
      const item = q.waiting.shift();
      try {
        item.resolve(await limiter.schedule(`slack:${chatId}`, item.run));
      } catch (err) {
        item.reject(err);
      }
    }
    q.running = false;
    if (outQueues.get(chatId) === q) outQueues.delete(chatId);
  }

  // Channels that refused the bot: chatId -> until. Notices and reactions are
  // not tried there meanwhile; an answer still is, and a success clears it.
  const muted = new Map();
  function isMuted(chatId) {
    const t = now();
    for (const [id, until] of muted) if (t >= until) muted.delete(id);
    return muted.has(chatId);
  }

  // The bot cannot be in this chat any more: unbind it.
  function noteFailure(chatId, err) {
    if (!err) return;
    if (REFUSED.has(err.code)) muted.set(chatId, now() + MUTE_MS);
    if (GONE.has(err.code)) detachIfBound(chatId);
  }

  // Posts `text` in the chat, in the thread of `replyTo` when given.
  async function deliver({ chatId, replyTo, text, notice = false }) {
    const id = String(chatId);
    const messageIds = [];
    const where = parseChatId(id);
    if (!where) return { ok: false, messageIds };
    if (notice && isMuted(id)) return { ok: false, messageIds };
    const threadTs = replyTo != null && TS.test(String(replyTo)) ? threadOf.get(`${id}:${replyTo}`) || String(replyTo) : null;
    try {
      for (const chunk of splitMessage(text, MESSAGE_MAX)) {
        const body = plainText
          ? { channel: where.channel, text: plainOutgoing(chunk), unfurl_links: false, unfurl_media: false }
          : { channel: where.channel, markdown_text: outgoing(chunk), unfurl_links: false, unfurl_media: false };
        if (threadTs) body.thread_ts = threadTs;
        const res = await enqueueOut(id, notice, () => callFor(where.teamId, 'chat.postMessage', body, { signal: stopping.signal }));
        const ts = String(res.ts);
        messageIds.push(ts);
        if (TS.test(ts)) bounded(threadOf, `${id}:${ts}`, threadTs || ts, THREAD_OF_MAX);
        bounded(botThreads, `${id}:${threadTs || ts}`, true, THREADS_MAX);
      }
      muted.delete(id);
      return { ok: true, messageIds };
    } catch (err) {
      noteFailure(id, err);
      if (err && err.dropped) log(`slack notice to ${id} dropped: queue full`);
      else log('slack send failed:', describe(err));
      if (messageIds.length) return { ok: true, partial: true, messageIds };
      return { ok: false, messageIds };
    }
  }

  const send = (args) => deliver(args);
  const say = (chatId, ts, text) => track(deliver({ chatId, replyTo: ts, text, notice: true }));
  const post = (chatId, text) => track(deliver({ chatId, text, notice: true }));

  async function react(chatId, ts) {
    if (isMuted(chatId)) return;
    const where = parseChatId(chatId);
    try {
      await callFor(where.teamId, 'reactions.add', { channel: where.channel, timestamp: ts, name: 'eyes' });
    } catch (err) {
      if (err.code === 'already_reacted') return;
      noteFailure(chatId, err);
      log('slack reaction failed:', err.message);
    }
  }

  // ---- links -------------------------------------------------------------------

  // Both kinds start by adding the app to the workspace; the code then goes
  // in the channel (or in a direct message to the bot).
  const linkFor = () => installUrl;
  const sayFor = (code, kind) => (kind === 'group' ? `@${botName} connect ${code}` : `connect ${code}`);

  // ---- binding -----------------------------------------------------------------

  function noteGone(chatId) {
    backfilled.delete(chatId);
    const prefix = `${chatId}:`;
    for (const map of [botThreads, threadOf]) for (const key of [...map.keys()]) if (key.startsWith(prefix)) map.delete(key);
  }

  function detach(sessionId, chat) {
    store.unbind(PLATFORM, chat.id);
    noteGone(chat.id);
    hub.drop(sessionId, PLATFORM, chat.id);
    hub.publish(sessionId, { type: 'unbound', chat });
  }

  function detachIfBound(chatId) {
    const b = store.bindingFor(PLATFORM, chatId);
    if (b) detach(b.sessionId, { platform: PLATFORM, id: chatId, kind: b.kind, title: b.title });
  }

  function claim(code, kind, chat) {
    const used = store.useLink(String(code).toLowerCase(), kind);
    const session = used.error ? null : store.getSession(used.sessionId);
    if (!session || session.blocked) return { error: linkError(used.error) };
    if (kind === 'dm') {
      const existing = store.bindingFor(PLATFORM, chat.id);
      if (existing && existing.sessionId !== session.id) detach(existing.sessionId, chat);
    }
    const bound = store.bind(PLATFORM, chat.id, session.id, { kind, title: chat.title });
    if (bound.error) return { error: 'bound_elsewhere' };
    claims.drop(PLATFORM, chat.id); // a code posted earlier must not take the chat away
    muted.delete(chat.id);
    return { session };
  }

  // ---- incoming text -------------------------------------------------------------

  const mentionRe = (botUserId) => `<@${escapeRe(botUserId)}(?:\\|[^>]*)?>`;

  function mentionsBot(text, team) {
    return new RegExp(mentionRe(team.botUserId)).test(withoutCode(text));
  }

  // "connect <code>" after a leading (or before a trailing) mention of the bot.
  function connectCode(text, team, isDm) {
    const t = text.trim();
    if (isDm) return CONNECT.exec(t)?.[1] || null;
    const me = mentionRe(team.botUserId);
    const rest = t.replace(new RegExp(`^${me}\\s*`), '');
    const stripped = rest !== t ? rest : t.replace(new RegExp(`\\s*${me}$`), '');
    return stripped !== t ? CONNECT.exec(stripped.trim())?.[1] || null : null;
  }

  // Slack mrkdwn to plain text: the bot's own mention dropped at either end,
  // other mentions as @name, channels as #name, links as "label (url)",
  // special mentions as @here; the three entities unescaped last. Unknown
  // names are looked up within the message's `budget`.
  async function render(teamId, team, raw, budget) {
    const me = mentionRe(team.botUserId);
    let text = raw.replace(new RegExp(`^${me}\\s*`), '').replace(new RegExp(`\\s*${me}$`), '');
    const ids = [...new Set([...text.matchAll(/<@([UW][A-Z0-9]{1,20})(?:\|[^>]*)?>/g)].map((m) => m[1]))];
    const names = new Map();
    for (const id of ids) {
      const name = id === team.botUserId ? botName : await userName(teamId, id, budget);
      if (name) names.set(id, name);
    }
    text = text
      .replace(/<@([UW][A-Z0-9]{1,20})(?:\|([^>]*))?>/g, (w, id, label) => `@${names.get(id) || label || 'user'}`)
      .replace(/<#([CG][A-Z0-9]{1,20})(?:\|([^>]*))?>/g, (w, id, label) => `#${label || 'channel'}`)
      .replace(/<!([^|>]+)(?:\|([^>]*))?>/g, (w, id, label) => label || `@${id.split('^')[0]}`)
      .replace(/<([^@#!<>|][^<>|]*)\|([^<>]*)>/g, (w, url, label) => (label && label !== url ? `${label} (${url})` : url))
      .replace(/<([^@#!<>|][^<>]*)>/g, (w, url) => url)
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');
    return capText(text, TEXT_MAX);
  }

  function ignored(e, team) {
    return (
      !e ||
      e.type !== 'message' ||
      Boolean(e.bot_id) ||
      e.hidden === true ||
      (e.subtype !== undefined && !SUBTYPES.has(e.subtype)) ||
      typeof e.user !== 'string' ||
      !ID.test(e.user) ||
      e.user === team.botUserId ||
      typeof e.text !== 'string' ||
      e.text.trim() === '' ||
      typeof e.ts !== 'string' ||
      !TS.test(e.ts)
    );
  }

  // The budget of lookups for one message; the author's comes first.
  async function newBudget(teamId, e) {
    const budget = { left: LOOKUPS_PER_MESSAGE };
    await userName(teamId, e.user, budget);
    return budget;
  }

  async function messageEvent(teamId, team, e, chat, text, mentioned, missed) {
    return {
      type: 'message',
      chat,
      from: { id: e.user, name: (await userName(teamId, e.user, { left: 0 })) || 'someone' },
      text,
      messageId: e.ts,
      replyTo: null,
      mentioned,
      missed,
      ts: Math.round(Number(e.ts) * 1000),
    };
  }

  // When each throttled text was last sent: `kind:chatId` -> { at, every }.
  const noticeAt = new Map();
  function noticeDue(kind, chatId, every) {
    const t = now();
    for (const [key, n] of noticeAt) if (t - n.at >= n.every) noticeAt.delete(key);
    const key = `${kind}:${chatId}`;
    if (noticeAt.has(key)) return false;
    noticeAt.set(key, { at: t, every });
    return true;
  }

  function alreadyBackfilled(chatId, ts, mentioned) {
    const b = backfilled.get(chatId);
    if (!b) return false;
    if (tsValue(ts) > b.upTo) {
      backfilled.delete(chatId);
      return false;
    }
    return b.ids.has(ts) && !mentioned;
  }

  // Publish up to the last 15 messages before `latest` (a ts), oldest first,
  // as context. Best effort: one call, no waiting on a rate limit.
  async function backfill(session, chat, latest) {
    const where = parseChatId(chat.id);
    const team = store.slackTeam(where.teamId);
    if (!team) return;
    let res;
    try {
      res = await callFor(
        where.teamId,
        'conversations.history',
        { channel: where.channel, latest, inclusive: false, limit: BACKFILL_LIMIT },
        { retries: 0 },
      );
    } catch (err) {
      log(`slack backfill of ${chat.id} failed:`, err.message);
      return;
    }
    const list = Array.isArray(res.messages) ? res.messages.slice(0, BACKFILL_LIMIT) : [];
    const limit = tsValue(latest);
    const ids = new Set();
    let upTo = null;
    for (const m of [...list].reverse()) {
      const e = { type: 'message', ...m };
      if (ignored(e, team) || tsValue(e.ts) >= limit) continue;
      if (connectCode(e.text, team, false)) continue;
      bounded(threadOf, `${chat.id}:${e.ts}`, e.thread_ts || e.ts, THREAD_OF_MAX);
      const text = await render(where.teamId, team, e.text, await newBudget(where.teamId, e));
      hub.publish(session.id, await messageEvent(where.teamId, team, e, chat, text, false, false));
      ids.add(e.ts);
      const v = tsValue(e.ts);
      if (upTo === null || v > upTo) upTo = v;
    }
    if (upTo !== null) backfilled.set(chat.id, { upTo, ids });
  }

  const nowTs = () => `${Math.floor(Date.now() / 1000)}.999999`;

  // After a session claimed a channel with the code the bot posted (see the
  // server): the connected line, then the last 15 messages as context.
  function announce(claimed, session) {
    const chat = { platform: PLATFORM, id: String(claimed.id), kind: claimed.kind, title: claimed.title };
    const where = parseChatId(chat.id);
    if (!where || !store.slackTeam(where.teamId)) {
      // The workspace went away between the code and the claim.
      detachIfBound(chat.id);
      return;
    }
    muted.delete(chat.id);
    // Nobody triggered it: the channel's remembered language.
    post(chat.id, textsFor(store.chatLang(PLATFORM, chat.id)).SLACK_TEXT.announce(session, botName));
    const latest = nowTs();
    inChat(chat.id, () => backfill(session, chat, latest));
  }

  async function handleConnect(e, chat, code) {
    const claimed = claim(code, chat.kind, chat);
    // The person's language is looked up after the claim, so no call delays it.
    const { TEXT, SLACK_TEXT } = textsFor(await userLang(parseChatId(chat.id).teamId, e.user));
    if (claimed.error) {
      say(chat.id, e.ts, TEXT[claimed.error === 'bound_elsewhere' ? 'boundElsewhere' : claimed.error]);
      return;
    }
    const { session } = claimed;
    if (chat.kind === 'group') {
      post(chat.id, SLACK_TEXT.announce(session, botName));
      hub.publish(session.id, { type: 'bound', chat });
      // Only what came before the connect line is context.
      await backfill(session, chat, e.ts);
    } else {
      say(chat.id, e.ts, TEXT.greet(session));
      hub.publish(session.id, {
        type: 'guest_joined',
        chat,
        from: { id: e.user, name: (await userName(parseChatId(chat.id).teamId, e.user)) || 'someone' },
      });
    }
  }

  // A code for the session to claim this channel with ("bot first").
  const codeFor = (chat) => format(claims.issue(PLATFORM, chat));

  async function handleMessage(teamId, team, e) {
    const kind = KINDS[e.channel_type];
    if (!kind || ignored(e, team) || typeof e.channel !== 'string' || !ID.test(e.channel)) return;
    const chatId = chatIdOf(teamId, e.channel);
    const threadTs = typeof e.thread_ts === 'string' && TS.test(e.thread_ts) ? e.thread_ts : null;
    bounded(threadOf, `${chatId}:${e.ts}`, threadTs || e.ts, THREAD_OF_MAX);

    const budget = { left: LOOKUPS_PER_MESSAGE }; // the author's lookup comes first
    const title =
      kind === 'dm' ? (await userName(teamId, e.user, budget)) || 'someone' : await groupTitle(teamId, team, e.channel);
    const chat = { platform: PLATFORM, id: chatId, kind, title };
    const mentioned =
      kind === 'dm' ||
      mentionsBot(e.text, team) ||
      (threadTs !== null && (botThreads.has(`${chatId}:${threadTs}`) || e.parent_user_id === team.botUserId));

    const code = connectCode(e.text, team, kind === 'dm');
    if (code) {
      await handleConnect(e, chat, code);
      return;
    }

    const binding = store.bindingFor(PLATFORM, chatId);
    if (!binding) {
      if (kind === 'dm') {
        if (noticeDue('dm', chatId, NOTICE_EVERY_MS)) {
          const { TEXT, SLACK_TEXT } = textsFor(await userLang(teamId, e.user, budget));
          say(chatId, e.ts, store.wasBound(PLATFORM, chatId) ? TEXT.disconnected : SLACK_TEXT.noCode);
        }
      } else if (mentioned && noticeDue('code', chatId, NOTICE_EVERY_MS)) {
        const lang = await userLang(teamId, e.user, budget);
        store.setChatLang(PLATFORM, chatId, lang);
        const { SLACK_TEXT } = textsFor(lang);
        const text = store.wasBound(PLATFORM, chatId) ? SLACK_TEXT.disconnected : SLACK_TEXT.notConnected;
        say(chatId, e.ts, text(codeFor(chat)));
      }
      return;
    }
    const session = store.getSession(binding.sessionId);
    if (!session || session.blocked) return;
    if (alreadyBackfilled(chatId, e.ts, mentioned)) return;

    const online = hub.isOnline(session.id);
    const missed = mentioned && !online;
    await userName(teamId, e.user, budget);
    const text = await render(teamId, team, e.text, budget);
    // "@OneTagAi mentions only" / "@OneTagAi listen" in a channel. Never published.
    const toggle = kind === 'group' && mentionsBot(e.text, team) ? TOGGLE.exec(text.trim()) : null;
    if (toggle) {
      await handleMentions(teamId, e, chat, binding.sessionId, /^m/i.test(toggle[1]));
      return;
    }
    hub.publish(session.id, await messageEvent(teamId, team, e, chat, text, mentioned, missed));
    if (!mentioned) {
      // Offered to the session, which answers only if it is meant for it.
      // No reaction, no bot text, no API call, whatever the hub decides.
      if (kind === 'group' && !store.mentionsOnly(PLATFORM, chatId)) hub.overhear(session.id, chat, e.ts);
      return;
    }
    // The author was looked up above: no further call.
    const { TEXT } = textsFor(await userLang(teamId, e.user, { left: 0 }));
    if (!online) {
      if (noticeDue('offline', chatId, NOTICE_EVERY_MS)) say(chatId, e.ts, TEXT.offline(session));
    } else if (hub.idleFor(session.id) > IDLE_NOTICE_SEC && noticeDue('idle', chatId, IDLE_NOTICE_EVERY_MS)) {
      say(chatId, e.ts, TEXT.idle(session));
    } else track(react(chatId, e.ts));
  }

  // The person who invited the bot, or a workspace admin or owner, switches
  // "mentions only" on or off; anyone else is refused, once per channel per
  // minute. The author was looked up for the message already.
  async function handleMentions(teamId, e, chat, sessionId, on) {
    const chatId = chat.id;
    const inviter = store.adderOf(PLATFORM, chatId) === e.user;
    // Admin rights can be taken away: a flag older than ADMIN_RECHECK_MS is
    // looked up again (one users.info, on this path only).
    let info = await userInfo(teamId, e.user);
    if (!inviter && info && !(now() - info.at < ADMIN_RECHECK_MS)) {
      users.delete(`${teamId}:${e.user}`);
      info = (await userInfo(teamId, e.user)) || info;
    }
    const { TEXT, SLACK_TEXT } = textsFor(pickLang(info?.locale));
    const allowed = inviter || Boolean(info?.admin && now() - info.at < ADMIN_RECHECK_MS);
    if (!allowed) {
      if (noticeDue('mentions', chatId, NOTICE_EVERY_MS)) say(chatId, e.ts, SLACK_TEXT.noMentions);
      return;
    }
    store.setMentionsOnly(PLATFORM, chatId, on);
    if (on) hub.forget(sessionId, chat);
    say(chatId, e.ts, on ? TEXT.mentionsOnly(`@${botName} listen`) : TEXT.listening(`@${botName} mentions only`));
  }

  // The bot was added to a channel: post a code there, unless it is bound.
  // In the language of whoever invited it, else the channel's remembered one.
  async function handleJoined(teamId, team, e) {
    if (e.user !== team.botUserId || typeof e.channel !== 'string' || !ID.test(e.channel)) return;
    const chatId = chatIdOf(teamId, e.channel);
    const inviter = typeof e.inviter === 'string' && ID.test(e.inviter) ? e.inviter : null;
    // Only the user id is kept: it decides who may switch "mentions only".
    if (inviter) store.setAdder(PLATFORM, chatId, inviter);
    if (store.bindingFor(PLATFORM, chatId)) return;
    const chat = { platform: PLATFORM, id: chatId, kind: 'group', title: await groupTitle(teamId, team, e.channel) };
    if (!noticeDue('code', chatId, NOTICE_EVERY_MS)) return;
    const lang = inviter ? await userLang(teamId, inviter) : store.chatLang(PLATFORM, chatId);
    store.setChatLang(PLATFORM, chatId, lang);
    post(chatId, textsFor(lang).SLACK_TEXT.joined(codeFor(chat)));
  }

  // A Slack Connect channel shared with another organization: nothing is
  // read, bound or coded there. A mention (or a connect line) gets one short
  // answer per channel per 10 minutes; any code for it is dropped.
  async function handleShared(teamId, team, e) {
    if (typeof e.channel !== 'string' || !ID.test(e.channel)) return;
    const chatId = chatIdOf(teamId, e.channel);
    claims.drop(PLATFORM, chatId);
    // Nobody is looked up here: the channel's remembered language.
    const { SLACK_TEXT } = textsFor(store.chatLang(PLATFORM, chatId));
    // A bound channel that became shared is let go, and says so once.
    if (store.bindingFor(PLATFORM, chatId)) {
      detachIfBound(chatId);
      if (noticeDue('shared', chatId, SHARED_NOTICE_EVERY_MS)) post(chatId, SLACK_TEXT.shared);
      return;
    }
    if (e.type !== 'message' || !KINDS[e.channel_type] || ignored(e, team)) return;
    if (!mentionsBot(e.text, team) && !connectCode(e.text, team, false)) return;
    if (noticeDue('shared', chatId, SHARED_NOTICE_EVERY_MS)) say(chatId, e.ts, SLACK_TEXT.shared);
  }

  function handleLeft(teamId, e) {
    if (typeof e.channel !== 'string' || !ID.test(e.channel)) return;
    const chatId = chatIdOf(teamId, e.channel);
    claims.drop(PLATFORM, chatId);
    detachIfBound(chatId);
    noteGone(chatId);
    store.forgetChatLang(PLATFORM, chatId);
    store.forgetAdder(PLATFORM, chatId);
  }

  // One verified event_callback payload. The workspace is the installation
  // the event was delivered for (authorizations[0]); in a channel shared
  // with another organization that can differ from the envelope's team_id.
  function handleEvent(payload) {
    if (!payload || typeof payload !== 'object') return Promise.resolve();
    const auth = Array.isArray(payload.authorizations) ? payload.authorizations[0] : null;
    const authTeam = auth && typeof auth.team_id === 'string' && ID.test(auth.team_id) ? auth.team_id : null;
    const teamId = authTeam || payload.team_id;
    const e = payload.event;
    if (typeof teamId !== 'string' || !ID.test(teamId) || !e || typeof e !== 'object') return Promise.resolve();
    if (e.type === 'app_uninstalled') return inChat(`team:${teamId}`, () => confirmGone(teamId, 'app_uninstalled'));
    if (e.type === 'tokens_revoked') {
      const bots = e.tokens && Array.isArray(e.tokens.bot) ? e.tokens.bot : [];
      if (bots.length) return inChat(`team:${teamId}`, () => confirmGone(teamId, 'tokens_revoked'));
      return Promise.resolve();
    }
    const team = store.slackTeam(teamId);
    if (!team) return Promise.resolve();
    const shared =
      payload.is_ext_shared_channel === true ||
      (authTeam !== null && typeof payload.team_id === 'string' && payload.team_id !== authTeam);
    if (shared && (e.type === 'message' || e.type === 'member_joined_channel')) {
      if (typeof e.channel === 'string') return inChat(chatIdOf(teamId, e.channel), () => handleShared(teamId, team, e));
      return Promise.resolve();
    }
    switch (e.type) {
      case 'message':
        if (typeof e.channel === 'string') return inChat(chatIdOf(teamId, e.channel), () => handleMessage(teamId, team, e));
        break;
      case 'member_joined_channel':
        if (typeof e.channel === 'string') return inChat(chatIdOf(teamId, e.channel), () => handleJoined(teamId, team, e));
        break;
      case 'channel_left':
      case 'group_left':
        handleLeft(teamId, e);
        break;
      default:
        break;
    }
    return Promise.resolve();
  }

  // ---- HTTP: install, OAuth callback, events -------------------------------------

  function page(res, status, title, bodyHtml) {
    const html =
      '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
      `<title>${escapeHtml(title)}</title>` +
      '<style>body{font:16px/1.5 system-ui,sans-serif;max-width:36rem;margin:3rem auto;padding:0 1rem;color:#111}code{background:#f2f2f2;padding:.1rem .3rem}</style>' +
      `</head><body>${bodyHtml}</body></html>`;
    res.writeHead(status, {
      'content-type': 'text/html; charset=utf-8',
      'content-length': Buffer.byteLength(html),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    });
    res.end(html);
  }

  function json(res, status, body) {
    if (res.headersSent || res.destroyed) return;
    const payload = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
    res.end(payload);
  }

  const failedPage = (res) =>
    page(
      res,
      400,
      'OneTag: not installed',
      `<h1>The app was not installed</h1><p>Something went wrong while adding ${escapeHtml(botName)} to Slack. <a href="${escapeHtml(installUrl)}">Try again</a>.</p>`,
    );

  // state = base64url(expiry ms, 8 bytes + 16 random bytes) "." base64url(HMAC of that).
  const stateMac = (body) => crypto.createHmac('sha256', stateKey).update(body).digest();
  function newState() {
    const raw = Buffer.alloc(24);
    raw.writeBigUInt64BE(BigInt(Math.floor(now() + STATE_TTL_MS)));
    crypto.randomBytes(16).copy(raw, 8);
    const body = raw.toString('base64url');
    return `${body}.${stateMac(body).toString('base64url')}`;
  }

  // Signed by us (in the one canonical spelling), not expired, not used
  // before; used from now on. A full used set forgets its oldest entry: a
  // replayed state only reaches Slack, whose codes work once.
  function takeState(state) {
    const m = typeof state === 'string' ? /^([A-Za-z0-9_-]{32})\.([A-Za-z0-9_-]{43})$/.exec(state) : null;
    if (!m) return false;
    const got = Buffer.from(m[2]);
    const want = Buffer.from(stateMac(m[1]).toString('base64url'));
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return false;
    const until = Number(Buffer.from(m[1], 'base64url').readBigUInt64BE(0));
    const t = now();
    if (t >= until) return false;
    for (const [s, u] of usedStates) if (t >= u) usedStates.delete(s);
    if (usedStates.has(m[1])) return false;
    while (usedStates.size >= maxUsedStates) usedStates.delete(usedStates.keys().next().value);
    usedStates.set(m[1], until);
    return true;
  }

  function install(res) {
    const state = newState();
    const qs = new URLSearchParams({ client_id: clientId, scope: SCOPES, state, redirect_uri: redirectUri });
    res.writeHead(302, { location: `${authorizeUrl}?${qs}`, 'cache-control': 'no-store', 'content-length': 0 });
    res.end();
  }

  async function oauthCallback(url, res) {
    const state = url.searchParams.get('state');
    const code = url.searchParams.get('code');
    if (!code || code.length > 512) {
      log('slack install refused: no code');
      return failedPage(res);
    }
    if (!takeState(state)) {
      log('slack install refused: unknown, used or expired state');
      return failedPage(res);
    }
    let answer;
    try {
      answer = await api.call(
        'oauth.v2.access',
        { client_id: clientId, client_secret: clientSecret, code, redirect_uri: redirectUri },
        { form: true },
      );
    } catch (err) {
      log('slack install failed:', err.code || 'error');
      return failedPage(res);
    }
    if (answer.is_enterprise_install === true) {
      // Not kept: give the token back (best effort; nothing about it is logged).
      if (typeof answer.access_token === 'string' && answer.access_token) {
        await api.call('auth.revoke', {}, { token: answer.access_token, retries: 0 }).catch(() => {});
      }
      return page(
        res,
        400,
        'OneTag: not installed',
        `<h1>Not installed</h1><p>${escapeHtml(botName)} can be added to one workspace at a time, not to a whole Enterprise organization. Add it from the workspace you want to use it in.</p>`,
      );
    }
    const team = answer.team || {};
    const token = answer.access_token;
    if (
      typeof token !== 'string' ||
      !token.startsWith('xoxb-') ||
      typeof answer.bot_user_id !== 'string' ||
      !ID.test(answer.bot_user_id) ||
      typeof team.id !== 'string' ||
      !ID.test(team.id)
    ) {
      log('slack install failed: unexpected answer');
      return failedPage(res);
    }
    const name = sanitizeName(team.name || team.id);
    store.saveSlackTeam(team.id, { name, botToken: token, botUserId: answer.bot_user_id });
    log(`slack workspace ${team.id} installed`);
    const bot = escapeHtml(botName);
    return page(
      res,
      200,
      'OneTag: installed',
      `<h1>${bot} is installed in "${escapeHtml(name)}"</h1>` +
        '<p>Next:</p><ol>' +
        `<li>Invite @${bot} to a channel (in the channel, type <code>/invite @${bot}</code>). It posts a code.</li>` +
        '<li>Tell your AI session to run <code>npx -y onetagai connect &lt;code&gt;</code> with that code.</li>' +
        '</ol>',
    );
  }

  function readRaw(req) {
    return new Promise((resolve, reject) => {
      if (Number(req.headers['content-length']) > EVENT_BODY_MAX) {
        reject(Object.assign(new Error('too large'), { status: 413 }));
        return;
      }
      const chunks = [];
      let size = 0;
      let failed = false;
      req.on('data', (c) => {
        if (failed) return;
        size += c.length;
        if (size > EVENT_BODY_MAX) {
          failed = true;
          reject(Object.assign(new Error('too large'), { status: 413 }));
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        if (!failed) resolve(Buffer.concat(chunks));
      });
      req.on('error', reject);
    });
  }

  // X-Slack-Signature: v0=hex(hmac-sha256(signing secret, "v0:" + ts + ":" + body)),
  // with X-Slack-Request-Timestamp within 5 minutes of now.
  function verified(req, raw) {
    const ts = req.headers['x-slack-request-timestamp'];
    const sig = req.headers['x-slack-signature'];
    if (typeof ts !== 'string' || !/^\d{1,12}$/.test(ts) || typeof sig !== 'string') return false;
    if (Math.abs(Math.floor(now() / 1000) - Number(ts)) > SIGNATURE_WINDOW_SEC) return false;
    const mac = crypto.createHmac('sha256', signingSecret);
    mac.update(`v0:${ts}:`);
    mac.update(raw);
    const want = Buffer.from('v0=' + mac.digest('hex'));
    const got = Buffer.from(sig);
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  }

  async function events(req, res) {
    let raw;
    try {
      raw = await readRaw(req);
    } catch (err) {
      if (err.status === 413) {
        // Not drained: answer and close the connection.
        if (!res.headersSent && !res.destroyed) {
          const payload = JSON.stringify({ error: 'too_large' });
          res.writeHead(413, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), connection: 'close' });
          res.end(payload, () => req.destroy());
        } else req.destroy();
        return undefined;
      }
      req.resume();
      return json(res, 400, { error: 'bad_request' });
    }
    if (!verified(req, raw)) return json(res, 401, { error: 'unauthorized' });
    let payload;
    try {
      payload = JSON.parse(raw.toString('utf8'));
    } catch {
      return json(res, 400, { error: 'bad_json' });
    }
    if (!payload || typeof payload !== 'object') return json(res, 400, { error: 'bad_json' });
    if (payload.type === 'url_verification') {
      return json(res, 200, { challenge: typeof payload.challenge === 'string' ? payload.challenge : '' });
    }
    // Answer first (Slack waits 3 s at most), then work in the background.
    json(res, 200, { ok: true });
    if (payload.type !== 'event_callback') return undefined;
    const eventId = payload.event_id;
    if (typeof eventId === 'string' && eventId) {
      if (seenEvents.has(eventId)) return undefined; // a retry of one already handled
      bounded(seenEvents, eventId, true, EVENTS_SEEN_MAX);
    }
    track(handleEvent(payload));
    return undefined;
  }

  async function handleHttp(req, res, url) {
    const route = `${req.method} ${url.pathname}`;
    if (route === 'GET /slack/install') {
      req.resume();
      return install(res);
    }
    if (route === 'GET /slack/oauth') {
      req.resume();
      return oauthCallback(url, res);
    }
    if (route === 'POST /slack/events') return events(req, res);
    req.resume();
    return json(res, 404, { error: 'not_found' });
  }

  // ---- lifecycle -------------------------------------------------------------------

  async function start() {
    lifecycle = 'ready';
    if (stopping.signal.aborted) stopping = new AbortController();
    track(checkAllTeams());
  }

  async function stop() {
    lifecycle = 'stopped';
    stopping.abort();
    for (const teamId of [...goneRetries.keys()]) cancelGoneRetry(teamId);
  }

  return {
    start,
    stop,
    send,
    linkFor,
    sayFor,
    announce,
    idle,
    handleHttp,
    handleEvent,
    botName: () => botName,
    state: () => lifecycle,
  };
}

module.exports = { createSlack, PLATFORM, SCOPES };
