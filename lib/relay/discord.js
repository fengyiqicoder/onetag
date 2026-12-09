'use strict';

const { splitMessage, sanitizeName, isMessageId } = require('../shared/text');
const { TEXT, pickLang, textsFor, capText } = require('./texts');
const { createGateway } = require('./discord-gateway');
const { createDiscordRest } = require('./discord-rest');
const { describe } = require('../shared/retry');

const PLATFORM = 'discord';
const MESSAGE_MAX = 2000;
const REPLY_TEXT_MAX = 2000;
const BACKFILL_LIMIT = 50;
const IDLE_NOTICE_SEC = 600; // nobody has waited for questions this long
const IDLE_NOTICE_EVERY_MS = 10 * 60 * 1000; // per channel
const NOTICE_EVERY_MS = 60 * 1000; // offline, threads and unbound-dm texts, per channel
const OUT_QUEUE_MAX = 20; // bot messages waiting per channel
const MUTE_MS = 10 * 60 * 1000; // no bot notices or reactions after a refusal, per channel
const MEMBERS_PER_GUILD = 5000; // nicknames remembered per guild (memory only)
const CHANNEL_CACHE_MAX = 20000; // cached channels; a miss is one REST lookup
const READY_WAIT_MS = 60 * 1000; // for the guilds listed in READY to arrive
const DISCORD_EPOCH = 1420070400000n;

// Permission bits the bot asks for when it is added to a server.
const PERM = {
  ADD_REACTIONS: 1n << 6n,
  VIEW_CHANNEL: 1n << 10n,
  SEND_MESSAGES: 1n << 11n,
  READ_MESSAGE_HISTORY: 1n << 16n,
  SEND_MESSAGES_IN_THREADS: 1n << 38n,
};
const PERMISSIONS = Object.values(PERM)
  .reduce((a, b) => a | b, 0n)
  .toString(); // 274877975616
const EYES = '%F0%9F%91%80'; // 👀, URL-encoded for the reaction route
const ALLOWED_MENTIONS = { parse: [], replied_user: true };

const GROUP_TYPES = new Set([0, 5]); // GUILD_TEXT, GUILD_ANNOUNCEMENT
const THREAD_TYPES = new Set([10, 11, 12]);
const MESSAGE_TYPES = new Set([0, 19]); // DEFAULT, REPLY
const CONNECT = /^connect\s+([0-9a-f]{32})$/i;
// "@bot mentions only" / "@bot listen": the "mentions only" toggle.
const TOGGLE = /^(mentions only|listen)[.!]?$/i;
// A server's owner, or a role with Administrator or Manage Server, may switch it.
const MANAGE = (1n << 3n) | (1n << 5n);
const REFUSED = new Set([50001, 50013]); // Missing access, Missing permissions
const CANNOT_DM = 50007;

const personName = (user, member) => sanitizeName(member?.nick || user?.global_name || user?.username);
// The snowflake of a moment: messages created before it have smaller ids.
const snowflakeAt = (ms) => ((BigInt(Math.floor(ms)) - DISCORD_EPOCH) << 22n).toString();

class DroppedError extends Error {
  constructor() {
    super('queue full');
    this.dropped = true;
  }
}
const linkError = (error) => (error === 'used' || error === 'expired' ? error : 'invalid');

// The Discord side of the relay: turns gateway events into the same hub events
// the Telegram connector publishes, binds channels and direct chats, and sends
// replies. Chat content passes through memory only; nothing here touches disk.
// Every id (channel, message, user) is kept as a decimal string.
function createDiscord({
  token,
  applicationId,
  store,
  hub,
  limiter,
  rest,
  gateway,
  WebSocketImpl = globalThis.WebSocket,
  oauth = null,
  log = (...args) => console.error(...args),
  now = Date.now,
  channelCacheMax = CHANNEL_CACHE_MAX,
  setTimer = (fn, ms) => {
    const timer = setTimeout(fn, ms);
    if (timer.unref) timer.unref();
    return timer;
  },
  clearTimer = clearTimeout,
}) {
  rest = rest || createDiscordRest({ token, log });
  let stopping = new AbortController(); // aborted by stop(): no more send retries
  let botId = null;
  let botUsername = null;

  // Memory is kept small (the relay shares a small server): only the fields
  // used below are copied out of gateway payloads, never the payloads.
  const guilds = new Map(); // guildId -> { name, roleId: the bot's own managed role or null, locale, ownerId, managers: Set of role ids }
  const channels = new Map(); // channelId -> { guildId, name, type, parentId }, oldest first, capped
  const lookups = new Map(); // channelId -> in-flight GET /channels/{id}
  const backfilled = new Map(); // channelId -> { upTo: BigInt, ids: Set } of the last backfill
  const members = new Map(); // guildId -> Map<userId, nick>, only for guilds with a bound channel
  const boundIn = new Map(); // guildId -> Set of its bound channel ids

  for (const b of store.bindingsOn(PLATFORM)) if (b.kind === 'group' && b.guildId) noteBound(b.guildId, b.chatId);

  function noteBound(guildId, channelId) {
    let set = boundIn.get(guildId);
    if (!set) boundIn.set(guildId, (set = new Set()));
    set.add(channelId);
  }

  // Does the guild still have a bound channel? Bindings the owner removed
  // through the relay are noticed here; a guild left with none loses its
  // nicknames.
  function guildBound(guildId) {
    const set = boundIn.get(guildId);
    if (set) for (const id of set) if (!store.bindingFor(PLATFORM, id)) set.delete(id);
    if (set && set.size) return true;
    boundIn.delete(guildId);
    members.delete(guildId);
    return false;
  }

  function noteUnbound(channelId) {
    for (const [guildId, set] of boundIn) {
      if (set.delete(channelId)) guildBound(guildId);
    }
  }

  function rememberMember(guildId, user, member) {
    if (!guildId || !user || !member || !guildBound(guildId)) return;
    let m = members.get(guildId);
    if (!m) members.set(guildId, (m = new Map()));
    const id = String(user.id);
    m.delete(id);
    if (member.nick) {
      m.set(id, member.nick);
      if (m.size > MEMBERS_PER_GUILD) m.delete(m.keys().next().value);
    }
  }

  // Server nick when the message carries `member`; otherwise a nick seen
  // earlier in that guild; then global_name; then username.
  function nameOf(user, member, guildId) {
    if (member) return personName(user, member);
    const nick = guildId && user ? members.get(guildId)?.get(String(user.id)) : null;
    return personName(user, nick ? { nick } : null);
  }

  // Background work (bot texts, reactions, dispatch handling). `idle()` waits
  // for all of it (tests).
  const pending = new Set();
  function track(promise) {
    const p = Promise.resolve(promise)
      .catch((err) => log('discord background work failed:', err.message))
      .finally(() => pending.delete(p));
    pending.add(p);
    return p;
  }
  const background = track;

  async function idle() {
    while (pending.size) await Promise.allSettled([...pending]);
  }

  // Work for one channel runs in arrival order; channels never wait on each other.
  const chains = new Map();
  function inChannel(id, fn) {
    const prev = chains.get(id) || Promise.resolve();
    const run = prev.then(fn).catch((err) => log('discord event failed:', err.message));
    chains.set(id, run);
    run.then(() => {
      if (chains.get(id) === run) chains.delete(id);
    });
    track(run);
    return run;
  }

  // ---- sending -------------------------------------------------------------

  // Each channel's bot messages wait here, in front of the limiter, so a full
  // queue can drop a waiting notice without using up a send slot. At most
  // OUT_QUEUE_MAX wait: the oldest waiting notice goes first; a session's
  // answer is never dropped (a new notice is, when only answers wait).
  const outgoing = new Map(); // channelId -> { waiting: [], running: boolean }
  function enqueueOut(channelId, notice, run) {
    return new Promise((resolve, reject) => {
      let q = outgoing.get(channelId);
      if (!q) outgoing.set(channelId, (q = { waiting: [], running: false }));
      if (q.waiting.length >= OUT_QUEUE_MAX) {
        const i = q.waiting.findIndex((item) => item.notice);
        if (i !== -1) q.waiting.splice(i, 1)[0].reject(new DroppedError());
        else if (notice) {
          reject(new DroppedError());
          return;
        }
      }
      q.waiting.push({ notice, run, resolve, reject });
      pump(channelId, q);
    });
  }

  async function pump(channelId, q) {
    if (q.running) return;
    q.running = true;
    while (q.waiting.length) {
      const item = q.waiting.shift();
      try {
        item.resolve(await limiter.schedule(`discord:${channelId}`, item.run));
      } catch (err) {
        item.reject(err);
      }
    }
    q.running = false;
    if (outgoing.get(channelId) === q) outgoing.delete(channelId);
  }

  // Channels that refused the bot (Missing Access / Missing Permissions):
  // channelId -> { until, code }. While muted, bot-generated notices and
  // reactions are not tried there; a session's answer still is, and any
  // success clears the mute. Memory only; expired entries are pruned.
  const muted = new Map();
  function isMuted(channelId) {
    const t = now();
    for (const [id, m] of muted) if (t >= m.until) muted.delete(id);
    return muted.get(channelId) || null;
  }
  function noteFailure(channelId, err) {
    if (err && REFUSED.has(err.code)) muted.set(channelId, { until: now() + MUTE_MS, code: err.code });
  }

  // Like send(), and also reports the Discord error that stopped it.
  // `notice`: a bot-generated text, which a full queue may drop and a muted
  // channel never gets.
  async function deliver({ chatId, replyTo, text, notice = false }) {
    const channelId = String(chatId);
    const messageIds = [];
    if (notice) {
      const m = isMuted(channelId);
      if (m) return { ok: false, messageIds, error: { muted: true, status: 403, code: m.code } };
    }
    try {
      for (const [i, chunk] of splitMessage(text, MESSAGE_MAX).entries()) {
        const body = { content: chunk, allowed_mentions: ALLOWED_MENTIONS };
        if (i === 0 && isMessageId(replyTo)) {
          body.message_reference = { message_id: String(replyTo), fail_if_not_exists: false };
        }
        const result = await enqueueOut(channelId, notice, () =>
          rest.request('POST', `/channels/${channelId}/messages`, { body, retrySend: true, signal: stopping.signal }),
        );
        messageIds.push(String(result.id));
      }
      muted.delete(channelId);
      return { ok: true, messageIds };
    } catch (err) {
      noteFailure(channelId, err);
      if (err && err.dropped) log(`discord notice to ${channelId} dropped: queue full`);
      else if (err && err.status === 403 && REFUSED.has(err.code)) log(`discord send to ${channelId} refused: ${err.code}`);
      else log('discord send failed:', describe(err));
      // Once part of the reply is in the channel, sending it again would post
      // that part twice: report it as sent, cut off.
      if (messageIds.length) return { ok: true, partial: true, messageIds, error: err };
      return { ok: false, messageIds, error: err };
    }
  }

  async function send(args) {
    const { error, ...result } = await deliver(args);
    return result;
  }

  // The texts for a guild: its preferred_locale. Direct messages and guilds
  // not seen yet get English.
  const textsIn = (guildId) => textsFor(guildId ? pickLang(guilds.get(String(guildId))?.locale) : 'en');

  // Bot texts answer the message that triggered them, in the background so a
  // slow channel never holds up reading the gateway.
  const say = (d, text) => background(deliver({ chatId: d.channel_id, replyTo: d.id, text, notice: true }));
  const post = (chatId, text) => background(deliver({ chatId, text, notice: true }));

  async function react(d) {
    const channelId = String(d.channel_id);
    if (isMuted(channelId)) return;
    try {
      await rest.request('PUT', `/channels/${channelId}/messages/${d.id}/reactions/${EYES}/@me`);
    } catch (err) {
      noteFailure(channelId, err);
      log('discord reaction failed:', err.message);
    }
  }

  // ---- links ---------------------------------------------------------------

  // With OAuth configured, a group link is the one-click link: Discord adds
  // the bot, asks for a channel and comes back to /discord/oauth. There is no
  // one-click direct-message link (the user-install flow was never verified):
  // direct messages always use the typed line.
  function linkFor(code, kind) {
    const id = encodeURIComponent(applicationId);
    if (kind === 'group' && oauth) {
      const redirect = encodeURIComponent(oauth.redirectUri);
      const state = encodeURIComponent(`group.${code}`);
      return `https://discord.com/oauth2/authorize?client_id=${id}&scope=bot+webhook.incoming&permissions=${PERMISSIONS}&response_type=code&redirect_uri=${redirect}&state=${state}`;
    }
    if (kind === 'group') return `https://discord.com/oauth2/authorize?client_id=${id}&scope=bot&permissions=${PERMISSIONS}`;
    return `https://discord.com/users/${encodeURIComponent(botId || applicationId)}`;
  }

  // The line to post: in a channel (the only way without OAuth, and the
  // fallback for owners who cannot use the one-click link), or in a direct
  // message to the bot.
  function sayFor(code, kind) {
    return kind === 'group' ? `@${botUsername} connect ${code}` : `connect ${code}`;
  }

  // ---- caches --------------------------------------------------------------

  function cacheChannel(c, guildId) {
    if (!c || !c.id) return;
    const id = String(c.id);
    const info = {
      guildId: String(c.guild_id || guildId || ''),
      name: String(c.name || ''),
      type: c.type,
      parentId: c.parent_id ? String(c.parent_id) : null,
    };
    channels.delete(id);
    channels.set(id, info);
    if (channels.size > channelCacheMax) channels.delete(channels.keys().next().value);
    // A binding stored without its guild (made before guilds were recorded).
    if (info.guildId && store.bindingFor(PLATFORM, id)?.kind === 'group') noteBound(info.guildId, id);
  }

  // Channel info from the cache, or from one GET /channels/{id} on a miss.
  async function channelInfo(id) {
    const hit = channels.get(id);
    if (hit) return hit;
    if (!lookups.has(id)) {
      const p = rest
        .request('GET', `/channels/${id}`)
        .then((c) => {
          cacheChannel(c);
          return channels.get(id) || null;
        })
        .finally(() => lookups.delete(id));
      lookups.set(id, p);
    }
    return lookups.get(id);
  }

  function groupTitle(info) {
    const guild = guilds.get(info.guildId);
    return sanitizeName(guild ? `${guild.name} #${info.name}` : `#${info.name}`);
  }

  // ---- binding ---------------------------------------------------------------

  // Remove a chat's binding and tell its session.
  function detach(sessionId, chat) {
    store.unbind(PLATFORM, chat.id);
    noteUnbound(chat.id);
    hub.drop(sessionId, PLATFORM, chat.id);
    hub.publish(sessionId, { type: 'unbound', chat });
  }

  function detachIfBound(channelId) {
    const binding = store.bindingFor(PLATFORM, channelId);
    if (!binding) return;
    detach(binding.sessionId, { platform: PLATFORM, id: channelId, kind: binding.kind, title: binding.title });
  }

  // Use a link code and bind the chat to its session. Synchronous, so two
  // callers racing on one group code cannot both bind.
  // `guildId`: the channel's server, stored with a group binding.
  function claim(code, kind, chat, guildId = null) {
    const used = store.useLink(String(code).toLowerCase(), kind);
    const session = used.error ? null : store.getSession(used.sessionId);
    if (!session || session.blocked) return { error: linkError(used.error) };
    if (kind === 'dm') {
      const existing = store.bindingFor(PLATFORM, chat.id);
      if (existing && existing.sessionId !== session.id) detach(existing.sessionId, chat);
    }
    const bound = store.bind(PLATFORM, chat.id, session.id, {
      kind,
      title: chat.title,
      ...(kind === 'group' && guildId ? { guildId } : {}),
    });
    if (bound.error) return { error: 'bound_elsewhere' };
    muted.delete(String(chat.id)); // an owner just connected: always try the announcement again
    if (kind === 'group' && guildId) noteBound(guildId, chat.id);
    return { session };
  }

  const isConnectLine = (d, stripped, guildId) => mentionsBot(d, guildId) && CONNECT.test(stripped.trim());

  // Publish the channel's last 50 messages before `before` (a snowflake),
  // oldest first, as context. Anything from `before` on arrives live.
  async function backfill(session, chat, guildId, before) {
    let list;
    try {
      list = await rest.request('GET', `/channels/${chat.id}/messages`, { query: { limit: BACKFILL_LIMIT, before } });
    } catch (err) {
      log(`discord backfill of ${chat.id} failed:`, err.message);
      return;
    }
    if (!Array.isArray(list)) return;
    const limit = BigInt(before);
    const ids = new Set();
    let upTo = null;
    for (const m of [...list].reverse()) {
      if (ignored(m) || BigInt(m.id) >= limit) continue;
      const text = render(m, guildId);
      if (isConnectLine(m, text, guildId)) continue;
      hub.publish(session.id, messageEvent(m, chat, text, false, false, guildId));
      const id = BigInt(m.id);
      ids.add(String(m.id));
      if (upTo === null || id > upTo) upTo = id;
    }
    if (upTo !== null) backfilled.set(chat.id, { upTo, ids });
  }

  // Used by the OAuth callback: bind channelId in guildId with a group code.
  // A person is waiting on the page, so the channel lookup is one quick call
  // and the announcement is not awaited: `announced` resolves to
  // {ok: true}, {ok: false, canPost: false} (the bot may not post there) or
  // {ok: false}, and never rejects. The code is used only once the channel
  // checks out: `no_access` (the bot cannot see the channel), `not_text`,
  // `wrong_server` and `failed` leave it unused.
  async function bindChannel({ code, guildId, channelId }) {
    const id = String(channelId);
    let info = channels.get(id) || null;
    if (!info) {
      try {
        cacheChannel(await rest.request('GET', `/channels/${id}`, { quick: true }));
        info = channels.get(id) || null;
      } catch (err) {
        log(`discord channel ${id} lookup failed:`, err.message);
        return { error: err && (err.status === 403 || err.status === 404) ? 'no_access' : 'failed' };
      }
    }
    if (!info) return { error: 'failed' };
    if (guildId != null && info.guildId && info.guildId !== String(guildId)) return { error: 'wrong_server' };
    if (!GROUP_TYPES.has(info.type)) return { error: 'not_text' };
    const chat = { platform: PLATFORM, id, kind: 'group', title: groupTitle(info) };
    const claimed = claim(code, 'group', chat, info.guildId);
    if (claimed.error) return { error: claimed.error };
    const text = textsIn(info.guildId).DISCORD_TEXT.announce(claimed.session, botUsername);
    const announced = deliver({ chatId: id, text, notice: true }).then(
      (res) => {
        if (res.ok) return { ok: true };
        if (res.error && res.error.status === 403 && REFUSED.has(res.error.code)) return { ok: false, canPost: false };
        return { ok: false };
      },
    );
    track(announced);
    hub.publish(claimed.session.id, { type: 'bound', chat });
    // No connect message to anchor on: everything created before now is context.
    const before = snowflakeAt(Date.now());
    inChannel(id, () => backfill(claimed.session, chat, info.guildId, before));
    const guildName = guilds.get(info.guildId)?.name || '';
    return { ok: true, channelName: info.name, guildName, announced };
  }

  // Used by the OAuth callback: open a direct chat with userId and bind it.
  async function bindDm({ code, userId }) {
    let dm;
    try {
      dm = await rest.request('POST', '/users/@me/channels', { body: { recipient_id: String(userId) } });
    } catch (err) {
      log('discord open dm failed:', err.message);
      return { error: err && err.code === CANNOT_DM ? 'cannot_dm' : 'failed' };
    }
    const dmChannelId = String(dm.id);
    const user = (dm.recipients || []).find((r) => String(r.id) === String(userId)) || { id: String(userId) };
    const chat = { platform: PLATFORM, id: dmChannelId, kind: 'dm', title: personName(user) };
    const claimed = claim(code, 'dm', chat);
    if (claimed.error) return { error: claimed.error };
    const res = await deliver({ chatId: dmChannelId, text: TEXT.greet(claimed.session), notice: true });
    if (!res.ok) return { error: res.error && res.error.code === CANNOT_DM ? 'cannot_dm' : 'failed' };
    hub.publish(claimed.session.id, {
      type: 'guest_joined',
      chat,
      from: { id: String(userId), name: personName(user) },
    });
    return { ok: true, dmChannelId };
  }

  // ---- incoming messages -----------------------------------------------------

  // A mention of the bot's user, or of its own managed role (an easy pick in
  // the @ menu). Other roles and @everyone do not count.
  function mentionsBot(d, guildId = d.guild_id) {
    if (botId === null) return false;
    if ((d.mentions || []).some((u) => String(u.id) === botId)) return true;
    const role = guildId ? guilds.get(String(guildId))?.roleId ?? undefined : undefined;
    return role !== undefined && (d.mention_roles || []).some((r) => String(r) === role);
  }

  function ignored(d) {
    return (
      !d ||
      !d.author ||
      d.author.bot ||
      (botId !== null && String(d.author.id) === botId) ||
      d.webhook_id ||
      !MESSAGE_TYPES.has(d.type) ||
      typeof d.content !== 'string' ||
      d.content.trim() === '' ||
      !isMessageId(d.id)
    );
  }

  // Strip a leading or trailing mention of the bot (user or its role), and
  // show user mentions as @name.
  function render(d, guildId = d.guild_id) {
    let text = d.content;
    if (botId !== null) {
      const role = guildId ? guilds.get(String(guildId))?.roleId ?? undefined : undefined;
      const me = role ? `(?:<@!?${botId}>|<@&${role}>)` : `<@!?${botId}>`;
      text = text.replace(new RegExp(`^${me}\\s*`), '').replace(new RegExp(`\\s*${me}$`), '');
      if (role) text = text.split(`<@&${role}>`).join(`@${botUsername}`);
    }
    const names = new Map();
    for (const u of d.mentions || []) {
      names.set(String(u.id), String(u.id) === botId ? botUsername : nameOf(u, u.member, guildId));
    }
    return text.replace(/<@!?(\d+)>/g, (whole, id) => (names.has(id) ? `@${names.get(id)}` : whole));
  }

  function replyToOf(ref, guildId) {
    if (!ref || !isMessageId(ref.id)) return null;
    return {
      messageId: String(ref.id),
      fromName: nameOf(ref.author, ref.member, guildId),
      text: capText(String(ref.content ?? ''), REPLY_TEXT_MAX),
    };
  }

  function messageEvent(d, chat, text, mentioned, missed, guildId = d.guild_id) {
    return {
      type: 'message',
      chat,
      from: { id: String(d.author.id), name: nameOf(d.author, d.member, guildId) },
      text,
      messageId: String(d.id),
      replyTo: replyToOf(d.referenced_message, guildId),
      mentioned,
      missed,
      ts: Date.parse(d.timestamp),
    };
  }

  // When each throttled text was last sent per channel (in memory only):
  // `kind:channelId` -> { at, every }. Entries past their window are pruned.
  const noticeAt = new Map();
  function noticeDue(kind, chatId, every) {
    const t = now();
    for (const [key, n] of noticeAt) if (t - n.at >= n.every) noticeAt.delete(key);
    const key = `${kind}:${chatId}`;
    if (noticeAt.has(key)) return false;
    noticeAt.set(key, { at: t, every });
    return true;
  }

  // Already published as context by a backfill that raced with live
  // messages? A question is still delivered live, never swallowed.
  function alreadyBackfilled(chatId, id, mentioned) {
    const b = backfilled.get(chatId);
    if (!b) return false;
    if (BigInt(id) > b.upTo) {
      backfilled.delete(chatId);
      return false;
    }
    return b.ids.has(String(id)) && !mentioned;
  }

  async function handleMessage(d) {
    if (ignored(d)) return;
    const channelId = String(d.channel_id);
    const isDm = !d.guild_id;
    const { TEXT, DISCORD_TEXT } = textsIn(d.guild_id);
    if (!isDm) {
      rememberMember(String(d.guild_id), d.author, d.member);
      for (const u of d.mentions || []) rememberMember(String(d.guild_id), u, u.member);
    }
    let chat;
    if (isDm) {
      chat = { platform: PLATFORM, id: channelId, kind: 'dm', title: personName(d.author) };
    } else {
      let info;
      try {
        info = await channelInfo(channelId);
      } catch (err) {
        log(`discord channel ${channelId} lookup failed:`, err.message);
        return;
      }
      if (!info) return;
      const botAddressed = mentionsBot(d) || (botId !== null && String(d.referenced_message?.author?.id) === botId);
      if (THREAD_TYPES.has(info.type)) {
        if (botAddressed && noticeDue('threads', channelId, NOTICE_EVERY_MS)) say(d, DISCORD_TEXT.threads);
        return;
      }
      if (!GROUP_TYPES.has(info.type)) return;
      chat = { platform: PLATFORM, id: channelId, kind: 'group', title: groupTitle(info) };
    }

    const text = render(d);
    const mentioned =
      isDm || mentionsBot(d) || (botId !== null && String(d.referenced_message?.author?.id) === botId);

    // Typed binding: "@bot connect <code>" in a channel, "connect <code>" in a DM.
    const connect = isDm ? CONNECT.exec(d.content.trim()) : mentionsBot(d) ? CONNECT.exec(text.trim()) : null;
    if (connect) {
      await handleConnect(d, chat, connect[1]);
      return;
    }

    const binding = store.bindingFor(PLATFORM, channelId);
    if (!binding) {
      if (isDm) {
        if (noticeDue('dm', channelId, NOTICE_EVERY_MS)) {
          say(d, store.wasBound(PLATFORM, channelId) ? TEXT.disconnected : DISCORD_TEXT.noCode);
        }
      } else if (mentioned && noticeDue('unbound', channelId, NOTICE_EVERY_MS)) {
        say(d, store.wasBound(PLATFORM, channelId) ? TEXT.disconnected : DISCORD_TEXT.notConnected);
      }
      return;
    }
    const session = store.getSession(binding.sessionId);
    if (!session || session.blocked) return;
    if (alreadyBackfilled(channelId, d.id, mentioned)) return;

    // "@bot mentions only" / "@bot listen" in a channel. Never published.
    const toggle = !isDm && mentionsBot(d) ? TOGGLE.exec(text.trim()) : null;
    if (toggle) {
      handleMentions(d, chat, /^m/i.test(toggle[1]), TEXT, DISCORD_TEXT);
      return;
    }

    const online = hub.isOnline(session.id);
    const missed = mentioned && !online;
    hub.publish(session.id, messageEvent(d, chat, text, mentioned, missed));
    if (!mentioned) {
      // Offered to the session, which answers only if it is meant for it.
      // No reaction, no bot text, whatever the hub decides.
      if (!isDm && !store.mentionsOnly(PLATFORM, channelId)) hub.overhear(session.id, chat, String(d.id));
      return;
    }
    if (!online) {
      if (noticeDue('offline', channelId, NOTICE_EVERY_MS)) say(d, TEXT.offline(session));
    }
    // Online but nobody has waited for questions in a while: the question is
    // queued all the same, and the asker is told so (once per channel per 10 min).
    else if (hub.idleFor(session.id) > IDLE_NOTICE_SEC && noticeDue('idle', channelId, IDLE_NOTICE_EVERY_MS)) {
      say(d, TEXT.idle(session));
    }
    else background(react(d));
  }

  // A server admin (owner, Administrator or Manage Server) switches "mentions
  // only" on or off; anyone else is refused, once per channel per minute.
  function handleMentions(d, chat, on, TEXT, DISCORD_TEXT) {
    if (!canManage(d)) {
      if (noticeDue('mentions', chat.id, NOTICE_EVERY_MS)) say(d, DISCORD_TEXT.noMentions);
      return;
    }
    store.setMentionsOnly(PLATFORM, chat.id, on);
    const binding = store.bindingFor(PLATFORM, chat.id);
    if (on && binding) hub.forget(binding.sessionId, chat);
    say(d, on ? TEXT.mentionsOnly(`@${botUsername} listen`) : TEXT.listening(`@${botUsername} mentions only`));
  }

  async function handleConnect(d, chat, code) {
    const kind = chat.kind;
    const { TEXT, DISCORD_TEXT } = textsIn(d.guild_id);
    const claimed = claim(code, kind, chat, d.guild_id ? String(d.guild_id) : null);
    if (claimed.error) {
      say(d, TEXT[claimed.error === 'bound_elsewhere' ? 'boundElsewhere' : claimed.error]);
      return;
    }
    const { session } = claimed;
    if (kind === 'group') {
      post(chat.id, DISCORD_TEXT.announce(session, botUsername));
      hub.publish(session.id, { type: 'bound', chat });
      // Only what came before the connect line is context; later messages,
      // questions included, arrive live after it.
      await backfill(session, chat, String(d.guild_id), String(d.id));
    } else {
      say(d, TEXT.greet(session));
      hub.publish(session.id, {
        type: 'guest_joined',
        chat,
        from: { id: String(d.author.id), name: personName(d.author) },
      });
    }
  }

  // ---- bindings orphaned while the relay was down ----------------------------

  // After a READY (a new gateway session, not a resume), once every guild it
  // lists has arrived, a channel binding whose guild the bot is no longer in
  // was removed while the relay was down: unbind it like GUILD_DELETE does.
  // Guilds still unavailable are waited for, never taken as removed; if not
  // all arrive within READY_WAIT_MS, nothing is unbound this time.
  let startup = null; // { expected: Set, arrived: Set, timer }

  function startupBegin(list) {
    if (startup) clearTimer(startup.timer);
    if (!Array.isArray(list)) return; // no guild list: nothing can be judged, unbind nothing
    const expected = new Set();
    const arrived = new Set();
    for (const g of Array.isArray(list) ? list : []) {
      if (!g || g.id == null) continue;
      expected.add(String(g.id));
      if (g.unavailable !== true) arrived.add(String(g.id));
    }
    startup = { expected, arrived, timer: null };
    if (!startupCheck()) startup.timer = setTimer(() => startupEnd(true), READY_WAIT_MS);
  }

  function startupCheck() {
    if (!startup) return false;
    for (const id of startup.expected) if (!startup.arrived.has(id)) return false;
    startupEnd(false);
    return true;
  }

  function startupEnd(timedOut) {
    if (!startup) return;
    const { expected, arrived, timer } = startup;
    startup = null;
    if (timer) clearTimer(timer);
    let skipped = 0;
    for (const b of store.bindingsOn(PLATFORM)) {
      if (b.kind !== 'group') continue;
      const guildId = b.guildId || channels.get(b.chatId)?.guildId;
      if (!guildId || expected.has(guildId) || arrived.has(guildId)) continue;
      if (timedOut) {
        skipped++;
        continue;
      }
      log(`discord channel ${b.chatId} unbound: the bot is no longer in guild ${guildId}`);
      detach(b.sessionId, { platform: PLATFORM, id: b.chatId, kind: 'group', title: b.title });
    }
    if (timedOut) log(`discord: not every guild arrived after READY; ${skipped} binding(s) left to check at the next start`);
  }

  // ---- dispatches ------------------------------------------------------------

  // The bot left the guild (or the guild is gone): unbind its channels,
  // including bound ones the capped channel cache no longer holds.
  function forgetGuild(guildId) {
    for (const id of [...(boundIn.get(guildId) || [])]) detachIfBound(id);
    for (const [id, info] of channels) {
      if (info.guildId !== guildId) continue;
      detachIfBound(id);
      channels.delete(id);
    }
    guilds.delete(guildId);
    boundIn.delete(guildId);
    members.delete(guildId);
  }

  // The bot's own managed role carries tags.bot_id = the bot's user id.
  // Roles with Administrator or Manage Server are remembered (ids only).
  function noteRole(guildId, role) {
    const guild = guilds.get(guildId);
    if (!guild || !role || role.id == null) return;
    let perms = 0n;
    try {
      perms = BigInt(role.permissions ?? 0);
    } catch {
      perms = 0n;
    }
    if (!guild.managers) guild.managers = new Set();
    if (perms & MANAGE) guild.managers.add(String(role.id));
    else guild.managers.delete(String(role.id));
    const owner = role.tags && role.tags.bot_id;
    if (owner == null) return;
    if (String(owner) === (botId || String(applicationId))) guild.roleId = String(role.id);
  }

  // From the cached guild and the roles the message carries: no API call.
  function canManage(d) {
    const guild = guilds.get(String(d.guild_id));
    if (!guild) return false;
    if (guild.ownerId && guild.ownerId === String(d.author.id)) return true;
    const managers = guild.managers || new Set();
    if (managers.has(String(d.guild_id))) return true; // @everyone itself
    const roles = Array.isArray(d.member?.roles) ? d.member.roles : [];
    return roles.some((r) => managers.has(String(r)));
  }

  // Cache updates run at once (in gateway order); message work is queued per
  // channel. The returned promise settles when this dispatch is handled.
  function handleDispatch(t, d) {
    if (!d) return Promise.resolve();
    switch (t) {
      case 'READY':
        if (d.user) {
          botId = String(d.user.id);
          botUsername = d.user.username || botUsername;
        }
        startupBegin(d.guilds);
        break;
      case 'GUILD_CREATE':
      case 'GUILD_UPDATE': {
        if (d.unavailable === true) break; // an outage, not news about the guild
        const id = String(d.id);
        const locale = typeof d.preferred_locale === 'string' ? d.preferred_locale : (guilds.get(id)?.locale ?? null);
        const before = guilds.get(id);
        guilds.set(id, {
          name: String(d.name || ''),
          roleId: before?.roleId ?? null,
          locale,
          ownerId: d.owner_id != null ? String(d.owner_id) : (before?.ownerId ?? null),
          managers: before?.managers ?? new Set(),
        });
        for (const r of d.roles || []) noteRole(id, r);
        // Channels first: they tell which guilds have a bound channel.
        for (const c of d.channels || []) cacheChannel(c, id);
        for (const c of d.threads || []) cacheChannel(c, id);
        for (const m of d.members || []) rememberMember(id, m.user, m);
        if (t === 'GUILD_CREATE' && startup) {
          startup.arrived.add(id);
          startupCheck();
        }
        break;
      }
      case 'GUILD_ROLE_CREATE':
      case 'GUILD_ROLE_UPDATE':
        if (d.guild_id && d.role) noteRole(String(d.guild_id), d.role);
        break;
      case 'GUILD_ROLE_DELETE':
        if (d.guild_id && guilds.get(String(d.guild_id))?.roleId === String(d.role_id)) {
          guilds.get(String(d.guild_id)).roleId = null;
        }
        guilds.get(String(d.guild_id))?.managers?.delete(String(d.role_id));
        break;
      case 'GUILD_DELETE':
        if (d.unavailable !== true) {
          forgetGuild(String(d.id));
          if (startup) {
            startup.expected.delete(String(d.id));
            startupCheck();
          }
        }
        break;
      case 'CHANNEL_CREATE':
      case 'CHANNEL_UPDATE':
      case 'THREAD_CREATE':
      case 'THREAD_UPDATE':
        if (d.guild_id) cacheChannel(d);
        break;
      case 'CHANNEL_DELETE':
      case 'THREAD_DELETE':
        detachIfBound(String(d.id));
        noteUnbound(String(d.id));
        channels.delete(String(d.id));
        break;
      case 'MESSAGE_CREATE':
        if (d.channel_id) return inChannel(String(d.channel_id), () => handleMessage(d));
        break;
      default:
        break;
    }
    return Promise.resolve();
  }

  // ---- lifecycle ---------------------------------------------------------------

  const gw =
    gateway ||
    createGateway({
      token,
      rest,
      WebSocketImpl,
      log,
      onDispatch: (t, d) => {
        track(handleDispatch(t, d));
      },
    });

  async function start() {
    if (stopping.signal.aborted) stopping = new AbortController();
    await gw.start();
  }

  async function stop() {
    stopping.abort();
    if (startup) clearTimer(startup.timer);
    startup = null;
    await gw.stop();
  }

  const state = () => gw.state();

  return {
    start,
    stop,
    send,
    linkFor,
    sayFor,
    idle,
    state,
    handleDispatch,
    bindChannel,
    bindDm,
    botName: () => botUsername,
    // Tests only: the in-memory caches.
    cacheView: () => ({ guilds, channels, members }),
  };
}

module.exports = { createDiscord, PLATFORM };
