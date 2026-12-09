'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createStore } = require('../lib/relay/store');

function tmpFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onetag-'));
  return path.join(dir, 'store.json');
}

test('session auth accepts the right secret and rejects a wrong one', () => {
  const store = createStore(tmpFile());
  const { id, secret } = store.createSession({ owner: 'max', title: 'work' });
  assert.match(id, /^[0-9a-f]{16}$/);
  assert.match(secret, /^[0-9a-f]{48}$/);

  const session = store.auth(id, secret);
  assert.deepStrictEqual(session, { id, owner: 'max', title: 'work', blocked: false });

  const wrong = (secret[0] === 'a' ? 'b' : 'a') + secret.slice(1);
  assert.strictEqual(store.auth(id, wrong), null);
  assert.strictEqual(store.auth(id, 'short'), null);
  assert.strictEqual(store.auth('0000000000000000', secret), null);
});

test('blocked session fails auth', () => {
  const store = createStore(tmpFile());
  const { id, secret } = store.createSession({ owner: 'max', title: 'work' });
  store.setBlocked(id, true);
  assert.strictEqual(store.auth(id, secret), null);
  assert.strictEqual(store.getSession(id).blocked, true);
  store.setBlocked(id, false);
  assert.strictEqual(store.auth(id, secret).id, id);
});

test('updateSession changes owner and title and persists', () => {
  const file = tmpFile();
  const store = createStore(file);
  const { id } = store.createSession({ owner: 'max', title: 'work' });
  store.updateSession(id, { title: 'home' });
  assert.deepStrictEqual(store.getSession(id), { id, owner: 'max', title: 'home', blocked: false });
  store.updateSession(id, { owner: 'anna' });
  const reloaded = createStore(file);
  assert.deepStrictEqual(reloaded.getSession(id), { id, owner: 'anna', title: 'home', blocked: false });
});

test('group link works once then reports used', () => {
  const store = createStore(tmpFile());
  const { id } = store.createSession({ owner: 'max', title: 'work' });
  const code = store.createLink(id, 'group');
  assert.match(code, /^[0-9a-f]{32}$/);
  assert.deepStrictEqual(store.useLink(code, 'group'), { sessionId: id });
  assert.deepStrictEqual(store.useLink(code, 'group'), { error: 'used' });
  assert.deepStrictEqual(store.useLink('f'.repeat(32), 'group'), { error: 'unknown' });
  const dm = store.createLink(id, 'dm');
  assert.deepStrictEqual(store.useLink(dm, 'group'), { error: 'wrong_kind' });
});

test('group link expires after 15 minutes', () => {
  let t = 1_000_000;
  const store = createStore(tmpFile(), { now: () => t });
  const { id } = store.createSession({ owner: 'max', title: 'work' });
  const early = store.createLink(id, 'group');
  const late = store.createLink(id, 'group');
  t += 15 * 60 * 1000 - 1;
  assert.deepStrictEqual(store.useLink(early, 'group'), { sessionId: id });
  t += 1;
  assert.deepStrictEqual(store.useLink(late, 'group'), { error: 'expired' });
});

test('peekLink does not consume a group code', () => {
  let t = 1_000_000;
  const store = createStore(tmpFile(), { now: () => t });
  const { id } = store.createSession({ owner: 'max', title: 'work' });
  const code = store.createLink(id, 'group');
  assert.deepStrictEqual(store.peekLink(code, 'group'), { sessionId: id });
  assert.deepStrictEqual(store.peekLink(code, 'group'), { sessionId: id });
  assert.deepStrictEqual(store.useLink(code, 'group'), { sessionId: id });
  assert.deepStrictEqual(store.peekLink(code, 'group'), { error: 'used' });
  assert.deepStrictEqual(store.peekLink('f'.repeat(32), 'group'), { error: 'unknown' });
  const dm = store.createLink(id, 'dm');
  assert.deepStrictEqual(store.peekLink(dm, 'group'), { error: 'wrong_kind' });
  const late = store.createLink(id, 'group');
  t += 15 * 60 * 1000;
  assert.deepStrictEqual(store.peekLink(late, 'group'), { error: 'expired' });
  assert.deepStrictEqual(store.peekLink('__proto__', 'group'), { error: 'unknown' });
});

test('deleteLink removes one link and persists', () => {
  const file = tmpFile();
  const store = createStore(file);
  const { id } = store.createSession({ owner: 'max', title: 'work' });
  const a = store.createLink(id, 'group');
  const b = store.createLink(id, 'group');
  store.deleteLink(a);
  store.deleteLink('__proto__');
  assert.deepStrictEqual(store.peekLink(a, 'group'), { error: 'unknown' });
  assert.deepStrictEqual(store.peekLink(b, 'group'), { sessionId: id });
  assert.deepStrictEqual(createStore(file).peekLink(a, 'group'), { error: 'unknown' });
});

test('dm link is reusable until revoked', () => {
  let t = 1_000_000;
  const store = createStore(tmpFile(), { now: () => t });
  const { id } = store.createSession({ owner: 'max', title: 'work' });
  const code = store.createLink(id, 'dm');
  assert.match(code, /^[0-9a-f]{32}$/);
  assert.deepStrictEqual(store.useLink(code, 'dm'), { sessionId: id });
  t += 24 * 60 * 60 * 1000;
  assert.deepStrictEqual(store.useLink(code, 'dm'), { sessionId: id });
  const group = store.createLink(id, 'group');
  store.revokeLinks(id, 'dm');
  assert.deepStrictEqual(store.useLink(code, 'dm'), { error: 'unknown' });
  t = 1_000_000 + 24 * 60 * 60 * 1000;
  assert.deepStrictEqual(store.useLink(group, 'group'), { sessionId: id });
  const another = store.createLink(id, 'group');
  store.revokeLinks(id);
  assert.deepStrictEqual(store.useLink(another, 'group'), { error: 'unknown' });
});

test('binding a chat already bound to another session reports bound_elsewhere and keeps the first', () => {
  const store = createStore(tmpFile());
  const a = store.createSession({ owner: 'max', title: 'a' }).id;
  const b = store.createSession({ owner: 'max', title: 'b' }).id;
  assert.deepStrictEqual(store.bind('telegram', '-100', a, { kind: 'group', title: 'Team' }), { ok: true });
  assert.deepStrictEqual(store.bind('telegram', '-100', b, { kind: 'group', title: 'Other' }), {
    error: 'bound_elsewhere',
    sessionId: a,
  });
  assert.deepStrictEqual(store.bindingFor('telegram', '-100'), { sessionId: a, kind: 'group', title: 'Team' });
  assert.deepStrictEqual(store.chatsOf(a), [{ platform: 'telegram', chatId: '-100', kind: 'group', title: 'Team' }]);
  assert.deepStrictEqual(store.chatsOf(b), []);
});

test('rebinding the same session is ok', () => {
  const store = createStore(tmpFile());
  const a = store.createSession({ owner: 'max', title: 'a' }).id;
  assert.deepStrictEqual(store.bind('telegram', '42', a, { kind: 'dm', title: 'Max' }), { ok: true });
  assert.deepStrictEqual(store.bind('telegram', '42', a, { kind: 'dm', title: 'Max F' }), { ok: true });
  assert.deepStrictEqual(store.bindingFor('telegram', '42'), { sessionId: a, kind: 'dm', title: 'Max F' });
  assert.strictEqual(store.chatsOf(a).length, 1);
});

test('state survives reload from file', () => {
  let t = 1_000_000;
  const file = tmpFile();
  const store = createStore(file, { now: () => t });
  const { id, secret } = store.createSession({ owner: 'max', title: 'work' });
  store.setBlocked(id, true);
  store.setBlocked(id, false);
  const group = store.createLink(id, 'group');
  const dm = store.createLink(id, 'dm');
  // Created last: creating a link prunes the session's used group links.
  const used = store.createLink(id, 'group');
  store.useLink(used, 'group');
  store.bind('telegram', '-100', id, { kind: 'group', title: 'Team' });
  store.bind('telegram', '7', id, { kind: 'dm', title: 'Max' });
  store.unbind('telegram', '7');

  const re = createStore(file, { now: () => t });
  assert.deepStrictEqual(re.auth(id, secret), { id, owner: 'max', title: 'work', blocked: false });
  assert.deepStrictEqual(re.useLink(used, 'group'), { error: 'used' });
  assert.deepStrictEqual(re.useLink(group, 'group'), { sessionId: id });
  assert.deepStrictEqual(re.useLink(dm, 'dm'), { sessionId: id });
  assert.deepStrictEqual(re.bindingFor('telegram', '-100'), { sessionId: id, kind: 'group', title: 'Team' });
  assert.strictEqual(re.bindingFor('telegram', '7'), null);
  assert.strictEqual(re.wasBound('telegram', '7'), true);

  const mode = fs.statSync(file).mode & 0o777;
  assert.strictEqual(mode, 0o600);
});

test('the file never contains a raw secret', () => {
  const file = tmpFile();
  const store = createStore(file);
  const { id, secret } = store.createSession({ owner: 'max', title: 'work' });
  store.createLink(id, 'dm');
  store.bind('telegram', '1', id, { kind: 'dm', title: 'Max' });
  const content = fs.readFileSync(file, 'utf8');
  assert.ok(content.includes(id));
  assert.ok(!content.includes(secret));
});

test('wasBound is true after unbind', () => {
  const store = createStore(tmpFile());
  const a = store.createSession({ owner: 'max', title: 'a' }).id;
  assert.strictEqual(store.wasBound('telegram', '5'), false);
  store.bind('telegram', '5', a, { kind: 'dm', title: 'Max' });
  store.unbind('telegram', '5');
  assert.strictEqual(store.bindingFor('telegram', '5'), null);
  assert.deepStrictEqual(store.chatsOf(a), []);
  assert.strictEqual(store.wasBound('telegram', '5'), true);
  assert.strictEqual(store.wasBound('telegram', '6'), false);
});

const linkCount = (file) => Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).links).length;

test('creating a link drops the session\'s used and expired group links', () => {
  let t = 1_000_000;
  const file = tmpFile();
  const store = createStore(file, { now: () => t });
  const { id } = store.createSession({ owner: 'max', title: 'work' });
  const other = store.createSession({ owner: 'eve', title: 'x' }).id;
  const used = store.createLink(id, 'group');
  store.useLink(used, 'group');
  const expired = store.createLink(id, 'group');
  const othersUsed = store.createLink(other, 'group');
  store.useLink(othersUsed, 'group');
  t += 15 * 60 * 1000;
  const fresh = store.createLink(id, 'group');
  assert.deepStrictEqual(store.useLink(used, 'group'), { error: 'unknown' });
  assert.deepStrictEqual(store.useLink(expired, 'group'), { error: 'unknown' });
  assert.deepStrictEqual(store.useLink(othersUsed, 'group'), { error: 'used' });
  assert.deepStrictEqual(store.useLink(fresh, 'group'), { sessionId: id });
  assert.strictEqual(linkCount(file), 2);
});

test('a session keeps at most 5 unused group links, dropping the oldest', () => {
  let t = 1_000_000;
  const file = tmpFile();
  const store = createStore(file, { now: () => t });
  const { id } = store.createSession({ owner: 'max', title: 'work' });
  const other = store.createSession({ owner: 'eve', title: 'x' }).id;
  const othersGroup = store.createLink(other, 'group');
  const groups = [];
  for (let i = 0; i < 100; i++) {
    t += 1;
    groups.push(store.createLink(id, 'group'));
  }
  assert.strictEqual(linkCount(file), 5 + 1);
  for (const code of groups.slice(0, 95)) assert.deepStrictEqual(store.useLink(code, 'group'), { error: 'unknown' });
  for (const code of groups.slice(95)) assert.deepStrictEqual(store.useLink(code, 'group'), { sessionId: id });
  assert.deepStrictEqual(store.useLink(othersGroup, 'group'), { sessionId: other });
});

test('a session has one direct-chat link: createLink returns it until it is revoked', () => {
  let t = 1_000_000;
  const file = tmpFile();
  const store = createStore(file, { now: () => t });
  const { id } = store.createSession({ owner: 'max', title: 'work' });
  const other = store.createSession({ owner: 'eve', title: 'x' }).id;
  const dm = store.createLink(id, 'dm');
  const othersDm = store.createLink(other, 'dm');
  assert.notStrictEqual(othersDm, dm);
  for (let i = 0; i < 20; i++) {
    t += 24 * 60 * 60 * 1000;
    store.createLink(id, 'group');
    assert.strictEqual(store.createLink(id, 'dm'), dm);
  }
  assert.deepStrictEqual(store.useLink(dm, 'dm'), { sessionId: id });
  assert.strictEqual(createStore(file, { now: () => t }).createLink(id, 'dm'), dm, 'survives a reload');
  store.revokeLinks(id, 'dm');
  assert.deepStrictEqual(store.useLink(dm, 'dm'), { error: 'unknown' });
  const fresh = store.createLink(id, 'dm');
  assert.notStrictEqual(fresh, dm);
  assert.strictEqual(store.createLink(id, 'dm'), fresh);
  assert.deepStrictEqual(store.useLink(othersDm, 'dm'), { sessionId: other });
});

test('a binding can carry the guild id; bindingsOn lists one platform and survives reload', () => {
  const file = tmpFile();
  const store = createStore(file);
  const a = store.createSession({ owner: 'max', title: 'a' }).id;
  store.bind('discord', '11', a, { kind: 'group', title: 'Team #general', guildId: '10' });
  store.bind('discord', '20', a, { kind: 'dm', title: 'Bob' });
  store.bind('telegram', '-100', a, { kind: 'group', title: 'Team' });
  // bindingFor keeps its shape.
  assert.deepStrictEqual(store.bindingFor('discord', '11'), { sessionId: a, kind: 'group', title: 'Team #general' });
  const want = [
    { chatId: '11', sessionId: a, kind: 'group', title: 'Team #general', guildId: '10' },
    { chatId: '20', sessionId: a, kind: 'dm', title: 'Bob', guildId: null },
  ];
  assert.deepStrictEqual(store.bindingsOn('discord'), want);
  assert.deepStrictEqual(createStore(file).bindingsOn('discord'), want);
  assert.strictEqual(store.bindingsOn('slack').length, 0);
});

test('slack teams are stored, listed, read back after reload and removed with their bindings', () => {
  const file = tmpFile();
  const store = createStore(file);
  const a = store.createSession({ owner: 'max', title: 'a' }).id;
  store.saveSlackTeam('T1', { name: 'Acme', botToken: 'xoxb-1', botUserId: 'UB1' });
  store.saveSlackTeam('T2', { name: 'Beta', botToken: 'xoxb-2', botUserId: 'UB2' });
  assert.deepStrictEqual(store.slackTeam('T1'), { name: 'Acme', botToken: 'xoxb-1', botUserId: 'UB1' });
  assert.strictEqual(store.slackTeam('T3'), null);
  assert.strictEqual(store.slackTeam('constructor'), null);
  assert.deepStrictEqual(store.slackTeams().sort(), ['T1', 'T2']);
  assert.deepStrictEqual(createStore(file).slackTeam('T2'), { name: 'Beta', botToken: 'xoxb-2', botUserId: 'UB2' });
  assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);

  store.bind('slack', 'T1-C1', a, { kind: 'group', title: 'Acme #general' });
  store.bind('slack', 'T1-D1', a, { kind: 'dm', title: 'Bob' });
  store.bind('slack', 'T2-C1', a, { kind: 'group', title: 'Beta #general' });
  store.bind('discord', 'T1-C9', a, { kind: 'group', title: 'not slack' });
  const removed = store.removeSlackTeam('T1');
  assert.deepStrictEqual(
    removed.map((b) => b.chatId).sort(),
    ['T1-C1', 'T1-D1'],
  );
  assert.deepStrictEqual(removed.find((b) => b.chatId === 'T1-C1'), {
    chatId: 'T1-C1',
    sessionId: a,
    kind: 'group',
    title: 'Acme #general',
  });
  assert.strictEqual(store.slackTeam('T1'), null);
  assert.strictEqual(store.bindingFor('slack', 'T1-C1'), null);
  assert.strictEqual(store.wasBound('slack', 'T1-C1'), true);
  assert.ok(store.bindingFor('slack', 'T2-C1'));
  assert.ok(store.bindingFor('discord', 'T1-C9'));
  assert.deepStrictEqual(store.slackTeams(), ['T2']);
  assert.deepStrictEqual(createStore(file).slackTeams(), ['T2']);
  assert.deepStrictEqual(store.removeSlackTeam('T9'), []);
  store.setChatLang('slack', 'T2-C1', 'zh-Hans');
  store.setChatLang('slack', 'T3-C1', 'zh-Hans');
  store.removeSlackTeam('T2');
  assert.strictEqual(store.chatLang('slack', 'T2-C1'), 'en');
  assert.strictEqual(createStore(file).chatLang('slack', 'T3-C1'), 'zh-Hans');
});

test('the user who added the bot to a chat is stored as an id only, survives reload and can be forgotten', () => {
  const file = tmpFile();
  const store = createStore(file);
  assert.strictEqual(store.adderOf('telegram', '-100'), null);
  store.setAdder('telegram', -100, 42);
  assert.strictEqual(store.adderOf('telegram', '-100'), '42');
  assert.strictEqual(store.adderOf('telegram', '-101'), null);
  assert.strictEqual(store.adderOf('discord', '-100'), null);
  assert.strictEqual(createStore(file).adderOf('telegram', '-100'), '42');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).adders, { '["telegram","-100"]': '42' });
  store.setAdder('telegram', '-100', 7);
  assert.strictEqual(store.adderOf('telegram', '-100'), '7');
  store.forgetAdder('telegram', '-100');
  assert.strictEqual(store.adderOf('telegram', '-100'), null);
  assert.strictEqual(createStore(file).adderOf('telegram', '-100'), null);
  store.forgetAdder('telegram', '-999'); // no-op
});

test('an adder record moves to a new chat id (Telegram supergroup migration)', () => {
  const file = tmpFile();
  const store = createStore(file);
  store.setAdder('telegram', '-100', 42);
  store.moveAdder('telegram', -100, '-1009');
  assert.strictEqual(store.adderOf('telegram', '-100'), null);
  assert.strictEqual(store.adderOf('telegram', '-1009'), '42');
  assert.strictEqual(createStore(file).adderOf('telegram', '-1009'), '42');
  store.moveAdder('telegram', '-100', '-1009'); // already moved: no-op
  assert.strictEqual(store.adderOf('telegram', '-1009'), '42');
});

test('a chat language is remembered per chat, survives reload, moves and can be forgotten', () => {
  const file = tmpFile();
  const store = createStore(file);
  assert.strictEqual(store.chatLang('telegram', '-100'), 'en');
  store.setChatLang('telegram', -100, 'zh-Hans');
  assert.strictEqual(store.chatLang('telegram', '-100'), 'zh-Hans');
  assert.strictEqual(store.chatLang('slack', '-100'), 'en');
  assert.strictEqual(createStore(file).chatLang('telegram', '-100'), 'zh-Hans');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).langs, { '["telegram","-100"]': 'zh-Hans' });
  store.moveChatLang('telegram', -100, '-1009');
  assert.strictEqual(store.chatLang('telegram', '-100'), 'en');
  assert.strictEqual(store.chatLang('telegram', '-1009'), 'zh-Hans');
  store.moveChatLang('telegram', '-100', '-1009'); // already moved: no-op
  assert.strictEqual(store.chatLang('telegram', '-1009'), 'zh-Hans');
  // English is the default, so it is not stored; anything unknown is not stored either.
  store.setChatLang('telegram', '-1009', 'en');
  assert.strictEqual(store.chatLang('telegram', '-1009'), 'en');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).langs, {});
  store.setChatLang('telegram', '-1', 'de');
  assert.strictEqual(store.chatLang('telegram', '-1'), 'en');
  store.setChatLang('telegram', '-1', 'zh-Hans');
  store.forgetChatLang('telegram', '-1');
  assert.strictEqual(createStore(file).chatLang('telegram', '-1'), 'en');
  store.forgetChatLang('telegram', '-999'); // no-op
});

test('removing a Slack workspace skips a corrupt language key instead of throwing', () => {
  const file = tmpFile();
  fs.writeFileSync(file, JSON.stringify({ langs: { 'not json': 'zh-Hans', '["slack","T1-C1"]': 'zh-Hant', '["slack","T2-C1"]': 'zh-Hans' } }));
  const store = createStore(file);
  assert.deepStrictEqual(store.removeSlackTeam('T1'), []);
  assert.strictEqual(store.chatLang('slack', 'T1-C1'), 'en');
  assert.strictEqual(store.chatLang('slack', 'T2-C1'), 'zh-Hans');
  assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).langs).sort(), ['["slack","T2-C1"]', 'not json']);
});

test('a legacy zh-Hant chat language reads as zh-Hans; zh-Hant is no longer stored', () => {
  const file = tmpFile();
  fs.writeFileSync(file, JSON.stringify({ langs: { '["telegram","-100"]': 'zh-Hant' } }));
  const store = createStore(file);
  assert.strictEqual(store.chatLang('telegram', '-100'), 'zh-Hans');
  store.moveChatLang('telegram', '-100', '-1009');
  assert.strictEqual(store.chatLang('telegram', '-1009'), 'zh-Hans');
  store.setChatLang('telegram', '-1', 'zh-Hant');
  assert.strictEqual(store.chatLang('telegram', '-1'), 'en');
});

test('mentions only is kept per connected chat, survives reload and rebinding, and goes with the binding', () => {
  const file = tmpFile();
  const store = createStore(file);
  const a = store.createSession({ owner: 'max', title: 'a' }).id;
  assert.strictEqual(store.mentionsOnly('telegram', '-100'), false);
  store.setMentionsOnly('telegram', '-100', true); // not connected: nothing stored
  assert.strictEqual(store.mentionsOnly('telegram', '-100'), false);
  store.bind('telegram', '-100', a, { kind: 'group', title: 'Team' });
  store.setMentionsOnly('telegram', '-100', true);
  assert.strictEqual(store.mentionsOnly('telegram', '-100'), true);
  assert.strictEqual(createStore(file).mentionsOnly('telegram', '-100'), true);
  // bindingFor and chatsOf keep their shape.
  assert.deepStrictEqual(store.bindingFor('telegram', '-100'), { sessionId: a, kind: 'group', title: 'Team' });
  store.bind('telegram', '-100', a, { kind: 'group', title: 'Team 2' });
  assert.strictEqual(store.mentionsOnly('telegram', '-100'), true);
  store.setMentionsOnly('telegram', '-100', false);
  assert.strictEqual(store.mentionsOnly('telegram', '-100'), false);
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).bindings['["telegram","-100"]'].mentionsOnly, undefined);
  store.setMentionsOnly('telegram', '-100', true);
  store.unbind('telegram', '-100');
  store.bind('telegram', '-100', a, { kind: 'group', title: 'Team' });
  assert.strictEqual(store.mentionsOnly('telegram', '-100'), false);
});

test('removing a Slack workspace forgets who invited the bot to its channels, and nothing else', () => {
  const store = createStore(tmpFile());
  store.saveSlackTeam('T1', { name: 'Acme', botToken: 'xoxb-1', botUserId: 'UB' });
  store.setAdder('slack', 'T1-C1', 'U1');
  store.setAdder('slack', 'T2-C1', 'U2');
  store.setAdder('telegram', '-100', '7');
  store.removeSlackTeam('T1');
  assert.strictEqual(store.adderOf('slack', 'T1-C1'), null);
  assert.strictEqual(store.adderOf('slack', 'T2-C1'), 'U2');
  assert.strictEqual(store.adderOf('telegram', '-100'), '7');
});
