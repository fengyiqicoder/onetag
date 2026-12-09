'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');

const GROUP_LINK_TTL = 15 * 60 * 1000;
const MAX_GROUP_LINKS = 5; // unused group links per session, counting a new one

const hex = (bytes) => crypto.randomBytes(bytes).toString('hex');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest();
const own = (obj, key) => (Object.hasOwn(obj, key) ? obj[key] : null);
const chatKey = (platform, chatId) => JSON.stringify([String(platform), String(chatId)]);

// The relay's only persistent state: sessions, link codes, chat bindings (with
// a chat's "mentions only" flag), the id of whoever added the bot to a chat, a
// chat's language tag, and the Slack
// workspaces the app is installed in. Never holds chat content.
// Session secrets are kept only as SHA-256 hashes; a Slack workspace's bot
// token has to be kept as it is (it is sent to Slack), so it lives only here,
// in this mode-600 file.
// Every mutation is written synchronously to `file` (mode 600, temp + rename).
function createStore(file, { now = Date.now } = {}) {
  const state = load();

  function load() {
    const empty = { sessions: {}, links: {}, bindings: {}, unbound: {}, slackTeams: {}, adders: {}, langs: {} };
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return empty;
      throw err;
    }
    return { ...empty, ...JSON.parse(raw) };
  }

  function save() {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  function view(id) {
    const s = own(state.sessions, id);
    return s ? { id, owner: s.owner, title: s.title, blocked: s.blocked } : null;
  }

  function createSession({ owner, title }) {
    let id;
    do id = hex(8);
    while (state.sessions[id]);
    const secret = hex(24);
    state.sessions[id] = { owner, title, blocked: false, secretHash: sha256(secret).toString('hex') };
    save();
    return { id, secret };
  }

  function auth(id, secret) {
    const s = own(state.sessions, id);
    if (!s || typeof secret !== 'string') return null;
    const ok = crypto.timingSafeEqual(sha256(secret), Buffer.from(s.secretHash, 'hex'));
    if (!ok || s.blocked) return null;
    return view(id);
  }

  function getSession(id) {
    return own(state.sessions, id) ? view(id) : null;
  }

  function setBlocked(id, blocked) {
    const s = own(state.sessions, id);
    if (!s) return;
    s.blocked = Boolean(blocked);
    save();
  }

  function updateSession(id, { owner, title } = {}) {
    const s = own(state.sessions, id);
    if (!s) return;
    if (owner !== undefined) s.owner = owner;
    if (title !== undefined) s.title = title;
    save();
  }

  // Creating a group link first drops this session's used or expired group
  // links, then the oldest unused ones beyond MAX_GROUP_LINKS, so repeated
  // calls cannot grow the store without bound.
  function pruneGroupLinks(sessionId) {
    const mine = Object.entries(state.links).filter(([, link]) => link.sessionId === sessionId && link.kind === 'group');
    const live = [];
    for (const [code, link] of mine) {
      if (link.used || now() - link.createdAt >= GROUP_LINK_TTL) delete state.links[code];
      else live.push([code, link]);
    }
    live.sort((a, b) => a[1].createdAt - b[1].createdAt);
    for (const [code] of live.slice(0, Math.max(0, live.length - (MAX_GROUP_LINKS - 1)))) delete state.links[code];
  }

  // A session has one direct-chat link: the one it has is returned, so a
  // link the owner shared keeps working until revokeLinks deletes it.
  function createLink(sessionId, kind) {
    if (kind !== 'group' && kind !== 'dm') throw new Error(`unknown link kind: ${kind}`);
    if (kind === 'dm') {
      const existing = Object.keys(state.links).find((code) => {
        const link = state.links[code];
        return link.sessionId === sessionId && link.kind === 'dm';
      });
      if (existing) return existing;
    } else {
      pruneGroupLinks(sessionId);
    }
    let code;
    do code = hex(16);
    while (state.links[code]);
    state.links[code] = { sessionId, kind, createdAt: now(), used: false };
    save();
    return code;
  }

  // What useLink would answer, without using the link.
  function peekLink(code, kind) {
    const link = own(state.links, code);
    if (!link) return { error: 'unknown' };
    if (link.kind !== kind) return { error: 'wrong_kind' };
    if (kind === 'group') {
      if (link.used) return { error: 'used' };
      if (now() - link.createdAt >= GROUP_LINK_TTL) return { error: 'expired' };
    }
    return { sessionId: link.sessionId };
  }

  function useLink(code, kind) {
    const peeked = peekLink(code, kind);
    if (peeked.error) return peeked;
    if (kind === 'group') {
      state.links[code].used = true;
      save();
    }
    return peeked;
  }

  function deleteLink(code) {
    if (!own(state.links, code)) return;
    delete state.links[code];
    save();
  }

  function revokeLinks(sessionId, kind) {
    for (const [code, link] of Object.entries(state.links)) {
      if (link.sessionId === sessionId && (kind === undefined || link.kind === kind)) {
        delete state.links[code];
      }
    }
    save();
  }

  // `guildId` (optional): the server a Discord channel belongs to, so a
  // binding orphaned while the relay was down can be found at the next start.
  function bind(platform, chatId, sessionId, { kind, title, guildId }) {
    const key = chatKey(platform, chatId);
    const existing = own(state.bindings, key);
    if (existing && existing.sessionId !== sessionId) {
      return { error: 'bound_elsewhere', sessionId: existing.sessionId };
    }
    const mentionsOnly = Boolean(existing && existing.mentionsOnly);
    state.bindings[key] = { platform, chatId, sessionId, kind, title };
    if (guildId != null) state.bindings[key].guildId = String(guildId);
    if (mentionsOnly) state.bindings[key].mentionsOnly = true;
    delete state.unbound[key];
    save();
    return { ok: true };
  }

  function unbind(platform, chatId) {
    const key = chatKey(platform, chatId);
    if (!own(state.bindings, key)) return;
    delete state.bindings[key];
    state.unbound[key] = true;
    save();
  }

  function bindingFor(platform, chatId) {
    const key = chatKey(platform, chatId);
    const b = own(state.bindings, key);
    return b ? { sessionId: b.sessionId, kind: b.kind, title: b.title } : null;
  }

  // A connected chat set to "mentions only": its messages stay context, and
  // only mentions and replies to the bot reach the session as questions.
  // Kept on the binding, so it goes when the chat is disconnected; the
  // default (listening) is not stored.
  function setMentionsOnly(platform, chatId, on) {
    const b = own(state.bindings, chatKey(platform, chatId));
    if (!b || Boolean(b.mentionsOnly) === Boolean(on)) return;
    if (on) b.mentionsOnly = true;
    else delete b.mentionsOnly;
    save();
  }

  function mentionsOnly(platform, chatId) {
    return Boolean(own(state.bindings, chatKey(platform, chatId))?.mentionsOnly);
  }

  function chatsOf(sessionId) {
    return Object.values(state.bindings)
      .filter((b) => b.sessionId === sessionId)
      .map((b) => ({ platform: b.platform, chatId: b.chatId, kind: b.kind, title: b.title }));
  }

  function bindingsOn(platform) {
    return Object.values(state.bindings)
      .filter((b) => b.platform === platform)
      .map((b) => ({ chatId: b.chatId, sessionId: b.sessionId, kind: b.kind, title: b.title, guildId: b.guildId ?? null }));
  }

  function wasBound(platform, chatId) {
    return Object.hasOwn(state.unbound, chatKey(platform, chatId));
  }

  // Who added the bot to a chat (a platform user id, nothing else). Kept
  // like the bindings so it outlives a relay restart; forgotten when the bot
  // leaves the chat.
  function setAdder(platform, chatId, userId) {
    state.adders[chatKey(platform, chatId)] = String(userId);
    save();
  }

  function adderOf(platform, chatId) {
    return own(state.adders, chatKey(platform, chatId));
  }

  // A Telegram group upgraded to a supergroup gets a new chat id.
  function moveAdder(platform, fromChatId, toChatId) {
    const from = chatKey(platform, fromChatId);
    if (!Object.hasOwn(state.adders, from)) return;
    state.adders[chatKey(platform, toChatId)] = state.adders[from];
    delete state.adders[from];
    save();
  }

  function forgetAdder(platform, chatId) {
    const key = chatKey(platform, chatId);
    if (!Object.hasOwn(state.adders, key)) return;
    delete state.adders[key];
    save();
  }

  // The language the bot last spoke in a chat ('zh-Hans'; English, the
  // default, is not stored), for texts no person triggers. Kept, moved and
  // forgotten like the adder record. A 'zh-Hant' left in an older file reads
  // as 'zh-Hans'.
  const CHAT_LANGS = new Set(['zh-Hans']);
  function setChatLang(platform, chatId, lang) {
    const key = chatKey(platform, chatId);
    if (CHAT_LANGS.has(lang)) {
      if (state.langs[key] === lang) return;
      state.langs[key] = lang;
    } else {
      if (!Object.hasOwn(state.langs, key)) return;
      delete state.langs[key];
    }
    save();
  }

  function chatLang(platform, chatId) {
    const lang = own(state.langs, chatKey(platform, chatId));
    return lang === 'zh-Hans' || lang === 'zh-Hant' ? 'zh-Hans' : 'en';
  }

  function moveChatLang(platform, fromChatId, toChatId) {
    const from = chatKey(platform, fromChatId);
    if (!Object.hasOwn(state.langs, from)) return;
    state.langs[chatKey(platform, toChatId)] = state.langs[from];
    delete state.langs[from];
    save();
  }

  function forgetChatLang(platform, chatId) {
    const key = chatKey(platform, chatId);
    if (!Object.hasOwn(state.langs, key)) return;
    delete state.langs[key];
    save();
  }

  // ---- Slack workspaces --------------------------------------------------------

  function saveSlackTeam(teamId, { name, botToken, botUserId }) {
    state.slackTeams[String(teamId)] = { name: String(name), botToken: String(botToken), botUserId: String(botUserId) };
    save();
  }

  function slackTeam(teamId) {
    const t = own(state.slackTeams, String(teamId));
    return t ? { name: t.name, botToken: t.botToken, botUserId: t.botUserId } : null;
  }

  const slackTeams = () => Object.keys(state.slackTeams);

  // Forget a workspace (the app was uninstalled or its token revoked) and
  // unbind every Slack chat in it, forgetting their languages. Returns those
  // bindings, so the connector can tell their sessions.
  function removeSlackTeam(teamId) {
    const prefix = String(teamId) + '-';
    const removed = [];
    for (const [key, b] of Object.entries(state.bindings)) {
      if (b.platform !== 'slack' || !String(b.chatId).startsWith(prefix)) continue;
      removed.push({ chatId: b.chatId, sessionId: b.sessionId, kind: b.kind, title: b.title });
      delete state.bindings[key];
      state.unbound[key] = true;
    }
    let forgotten = 0; // language tags and inviter ids of the workspace's channels
    const keyPrefix = chatKey('slack', prefix).slice(0, -2); // '["slack","T1-'
    for (const table of [state.langs, state.adders]) {
      for (const key of Object.keys(table)) {
        if (key.startsWith(keyPrefix)) {
          delete table[key];
          forgotten++;
        }
      }
    }
    const had = Object.hasOwn(state.slackTeams, String(teamId));
    delete state.slackTeams[String(teamId)];
    if (had || removed.length || forgotten) save();
    return removed;
  }

  return {
    saveSlackTeam,
    slackTeam,
    slackTeams,
    removeSlackTeam,
    createSession,
    auth,
    getSession,
    setBlocked,
    updateSession,
    createLink,
    peekLink,
    deleteLink,
    useLink,
    revokeLinks,
    bind,
    unbind,
    bindingFor,
    setMentionsOnly,
    mentionsOnly,
    chatsOf,
    bindingsOn,
    wasBound,
    setAdder,
    adderOf,
    forgetAdder,
    moveAdder,
    setChatLang,
    chatLang,
    moveChatLang,
    forgetChatLang,
  };
}

module.exports = { createStore };
