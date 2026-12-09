'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createFakeSlack, postEvent } = require('./fake-slack');
const { createSlack, SCOPES } = require('../lib/relay/slack');
const { createStore } = require('../lib/relay/store');
const { createHub } = require('../lib/relay/hub');
const { createFakeTimers } = require('./fake-timers');
const { createLimiter } = require('../lib/relay/ratelimit');
const { createClaims } = require('../lib/relay/claims');
const { createServer } = require('../lib/relay/server');

const SECRET = 'signing-secret-for-tests';
const CLIENT_SECRET = 'client-secret-for-tests';
const PUBLIC = 'https://bot.example';
const T1 = { id: 'T1ACME', name: 'Acme', token: 'xoxb-acme-token-111', bot: 'UBOT1' };
const T2 = { id: 'T2BETA', name: 'Beta', token: 'xoxb-beta-token-222', bot: 'UBOT2' };
const C = 'C0GENERAL';
const D = 'D0BOBDM';
const BOB = 'U0BOB';
const CAROL = 'U0CAROL';

const ANNOUNCE =
  'Connected to Ann\'s session "billing bug". Just ask here: the session answers when a message is meant for it, and mentioning @OneTagAi always works. I read messages in this channel for context, starting with the last 15. For mentions only, send: @OneTagAi mentions only';
const GREET = `You're talking to Ann's session "billing bug". Just type your question.`;
const OFFLINE = "Ann's session is offline right now.";
const IDLE_TEXT = "Ann's session isn't answering right now. Your question is saved and will be answered when it's back.";
const CODE_TEXT = (code) =>
  [
    'To connect this channel to your AI session, tell the session to run:',
    '',
    'npx -y onetagai connect ' + code,
    '',
    'The code works once, for 15 minutes. Mention me for a new one.',
  ].join('\n');
const JOINED = (code) =>
  "Hi, I'm OneTag. I bring an AI session into this channel: people mention me and the answer comes from the session on its owner's computer.\n\n" +
  CODE_TEXT(code);
const NOT_CONNECTED = (code) => "I'm not connected to a session here yet.\n\n" + CODE_TEXT(code);
const NO_CODE = "OneTag connects an AI session to this chat. Ask the session's owner for a link.";
const CODE = /npx -y onetagai connect ([A-Z0-9]{4}-[A-Z0-9]{4})/;

async function setup(t, { install = true, slackOptions = {} } = {}) {
  const fake = await createFakeSlack();
  const clock = { t: Date.now() };
  const now = () => clock.t;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onetag-slack-'));
  const store = createStore(path.join(dir, 'store.json'), { now });
  const timers = createFakeTimers(clock);
  const hub = createHub({ now, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
  const published = [];
  const publish = hub.publish;
  hub.publish = (sid, ev) => {
    published.push({ sid, ev });
    return publish(sid, ev);
  };
  const limiter = createLimiter({ now, sleep: async (ms) => (clock.t += ms) });
  const claims = createClaims({ now });
  const logs = [];
  const log = (...args) => logs.push(args.join(' '));
  const slack = createSlack({
    clientId: '111.222',
    clientSecret: CLIENT_SECRET,
    signingSecret: SECRET,
    publicUrl: PUBLIC,
    store,
    hub,
    limiter,
    claims,
    now,
    log,
    apiBase: fake.url + '/api',
    authorizeUrl: 'https://slack.example/oauth/v2/authorize',
    ...slackOptions,
  });
  await slack.start();
  const server = createServer({ store, hub, claims, connectors: { slack }, adminToken: 'admin', log, now });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await slack.stop();
    await new Promise((r) => {
      server.close(r);
      server.closeAllConnections();
    });
    await fake.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for (const team of [T1, T2]) {
    fake.tokens[team.token] = { teamId: team.id, botUserId: team.bot };
    fake.channels[`${team.id}:${C}`] = { id: C, name: 'general' };
    fake.users[`${team.id}:${BOB}`] = { id: BOB, name: 'bob', real_name: 'Bob Lee', profile: { display_name: 'bobby' } };
    fake.users[`${team.id}:${CAROL}`] = { id: CAROL, name: 'carol', real_name: 'Carol', profile: { display_name: '' } };
    if (install) store.saveSlackTeam(team.id, { name: team.name, botToken: team.token, botUserId: team.bot });
  }
  const session = store.createSession({ owner: 'Ann', title: 'billing bug' });
  const ctx = { fake, clock, timers, store, hub, slack, logs, url, published, claims, sid: session.id, secret: session.secret };
  let n = 0;
  let tsSeq = 1765000000000000n;
  ctx.ts = () => {
    const v = String(tsSeq++);
    return `${v.slice(0, 10)}.${v.slice(10)}`;
  };
  ctx.post = async (team, event, extra = {}) => {
    const payload = {
      token: 'legacy',
      team_id: team.id,
      api_app_id: 'A0APP',
      event,
      type: 'event_callback',
      event_id: extra.eventId || `Ev${++n}`,
      event_time: Math.floor(clock.t / 1000),
    };
    const res = await postEvent(url, payload, { secret: SECRET, timestamp: Math.floor(clock.t / 1000), ...extra });
    await slack.idle();
    return res;
  };
  // A message event; `text` is the raw Slack text.
  ctx.msg = (text, o = {}) => ({
    type: 'message',
    channel: o.channel || C,
    channel_type: o.channel_type || 'channel',
    user: o.user || BOB,
    text,
    ts: o.ts || ctx.ts(),
    ...(o.thread_ts ? { thread_ts: o.thread_ts } : {}),
    ...(o.extra || {}),
  });
  ctx.say = async (text, o = {}) => {
    const e = ctx.msg(text, o);
    await ctx.post(o.team || T1, e);
    return e;
  };
  ctx.events = (sid = ctx.sid) => published.filter((p) => p.sid === sid).map((p) => p.ev);
  ctx.messages = (sid = ctx.sid) => ctx.events(sid).filter((e) => e.type === 'message');
  ctx.online = () => hub.poll(ctx.sid, 0, 0);
  // A poll from a CLI that takes overheard events, its agent waiting.
  ctx.listen = () => hub.poll(ctx.sid, 0, 0, { overheard: true });
  // Overheard events since the last call (they are acknowledged).
  let cursor = 0;
  ctx.overheard = async () => {
    const r = await hub.poll(ctx.sid, cursor, 0, { overheard: true });
    cursor = r.cursor;
    return r.events.filter((e) => e.type === 'overheard');
  };
  ctx.groupCode = () => store.createLink(ctx.sid, 'group');
  ctx.bind = async (team = T1, sid = ctx.sid) => {
    const code = store.createLink(sid, 'group');
    await ctx.say(`<@${team.bot}> connect ${code}`, { team });
    return `${team.id}-${C}`;
  };
  ctx.postedTo = (team, channel = C) => fake.posted.filter((p) => p.teamId === team.id && p.channel === channel);
  ctx.everything = () => [...logs, ...fake.posted.map((p) => JSON.stringify(p))].join('\n');
  return ctx;
}

// ---- signatures and retries ---------------------------------------------------

test('url_verification answers the challenge', async (t) => {
  const c = await setup(t);
  const res = await postEvent(c.url, { type: 'url_verification', challenge: 'abc123', token: 'x' }, { secret: SECRET });
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(res.body, { challenge: 'abc123' });
});

test('a forged signature or a 6-minute-old timestamp gets 401 and nothing is processed', async (t) => {
  const c = await setup(t);
  const code = c.groupCode();
  const forged = await c.post(T1, c.msg(`<@${T1.bot}> connect ${code}`), { signature: 'v0=' + 'a'.repeat(64) });
  assert.strictEqual(forged.status, 401);
  const wrongKey = await c.post(T1, c.msg(`<@${T1.bot}> connect ${code}`), { secret: 'not-the-secret' });
  assert.strictEqual(wrongKey.status, 401);
  // Signed correctly, but replayed six minutes later.
  const old = Math.floor(c.clock.t / 1000) - 6 * 60;
  const replayed = await c.post(T1, c.msg(`<@${T1.bot}> connect ${code}`), { timestamp: old });
  assert.strictEqual(replayed.status, 401);
  const noHeaders = await fetch(`${c.url}/slack/events`, { method: 'POST', body: '{}' });
  assert.strictEqual(noHeaders.status, 401);
  assert.strictEqual(c.store.bindingFor('slack', `${T1.id}-${C}`), null);
  assert.strictEqual(c.fake.calls.length, 0);
  assert.strictEqual(c.published.length, 0);
});

test('a Slack retry of the same event_id is processed once', async (t) => {
  const c = await setup(t);
  await c.bind();
  const before = c.messages().length;
  const e = c.msg('hello all');
  await c.post(T1, e, { eventId: 'EvSAME' });
  const again = await c.post(T1, e, { eventId: 'EvSAME', headers: { 'x-slack-retry-num': '1', 'x-slack-retry-reason': 'http_timeout' } });
  assert.strictEqual(again.status, 200);
  assert.strictEqual(c.messages().length, before + 1);
});

test('an oversized events body gets 413', async (t) => {
  const c = await setup(t);
  const res = await postEvent(c.url, 'x'.repeat(300 * 1024), { secret: SECRET, timestamp: Math.floor(c.clock.t / 1000) });
  assert.strictEqual(res.status, 413);
});

// ---- connect, session first ---------------------------------------------------

test('"@OneTagAi connect <code>" binds the channel, announces, publishes bound and backfills the last 15 before it', async (t) => {
  const c = await setup(t);
  const history = [];
  for (let i = 0; i < 20; i++) history.unshift({ type: 'message', user: BOB, text: `old ${i}`, ts: c.ts() });
  history.unshift({ type: 'message', bot_id: 'B1', text: 'a bot', ts: c.ts() });
  c.fake.history[`${T1.id}:${C}`] = history;
  const code = c.groupCode();
  const line = await c.say(`<@${T1.bot}> connect ${code}`);
  const chatId = `${T1.id}-${C}`;
  assert.deepStrictEqual(c.store.bindingFor('slack', chatId), { sessionId: c.sid, kind: 'group', title: 'Acme #general' });
  const [announce] = c.postedTo(T1);
  assert.strictEqual(announce.markdown_text, ANNOUNCE);
  assert.strictEqual(announce.text, undefined);
  assert.strictEqual(announce.thread_ts, undefined);
  assert.strictEqual(announce.unfurl_links, false);
  assert.strictEqual(announce.unfurl_media, false);
  const events = c.events();
  assert.deepStrictEqual(events[0], { type: 'bound', chat: { platform: 'slack', id: chatId, kind: 'group', title: 'Acme #general' } });
  const [history15] = c.fake.callsTo('conversations.history');
  assert.deepStrictEqual(history15.body, { channel: C, latest: line.ts, inclusive: 'false', limit: '15' });
  const ctx = c.messages();
  // The fake returns the 15 newest (one is a bot's): 14 people's messages, oldest first.
  assert.deepStrictEqual(ctx.map((m) => m.text), Array.from({ length: 14 }, (_, i) => `old ${i + 6}`));
  assert.ok(ctx.every((m) => m.mentioned === false && m.missed === false));
  assert.deepStrictEqual(ctx[0].from, { id: BOB, name: 'bobby' });
  assert.ok(!ctx.some((m) => m.text.includes('connect')));
});

test('a used code is refused in the thread of the connect line', async (t) => {
  const c = await setup(t);
  const code = c.groupCode();
  await c.say(`<@${T1.bot}> connect ${code}`);
  const second = await c.say(`<@${T1.bot}> connect ${code}`, { channel: 'C0OTHER' });
  const refusal = c.postedTo(T1, 'C0OTHER');
  assert.strictEqual(refusal.length, 1);
  assert.strictEqual(refusal[0].markdown_text, 'This link has already been used.');
  assert.strictEqual(refusal[0].thread_ts, second.ts);
});

test('a backfill that fails (rate limited) is ignored and the binding stands', async (t) => {
  const c = await setup(t);
  c.fake.rateLimitOnce('conversations.history', 60);
  const chatId = await c.bind();
  assert.ok(c.store.bindingFor('slack', chatId));
  assert.strictEqual(c.fake.callsTo('conversations.history').length, 1);
  assert.ok(c.logs.some((l) => l.includes('backfill')));
});

// ---- connect, bot first -------------------------------------------------------

test('the bot joining a channel posts a code; the session claims it, then the announce and backfill follow', async (t) => {
  const c = await setup(t);
  c.fake.history[`${T1.id}:${C}`] = [{ type: 'message', user: BOB, text: 'before', ts: c.ts() }];
  await c.post(T1, { type: 'member_joined_channel', user: T1.bot, channel: C, channel_type: 'C', team: T1.id });
  // Someone else joining posts nothing.
  await c.post(T1, { type: 'member_joined_channel', user: BOB, channel: C, channel_type: 'C', team: T1.id });
  const posted = c.postedTo(T1);
  assert.strictEqual(posted.length, 1);
  const code = CODE.exec(posted[0].markdown_text)[1];
  assert.strictEqual(posted[0].markdown_text, JOINED(code));
  const res = await fetch(`${c.url}/v1/sessions/${c.sid}/claims`, {
    method: 'POST',
    headers: { authorization: `Bearer ${c.secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual((await res.json()).chat, { platform: 'slack', id: `${T1.id}-${C}`, kind: 'group', title: 'Acme #general' });
  await c.slack.idle();
  assert.strictEqual(c.postedTo(T1)[1].markdown_text, ANNOUNCE);
  assert.deepStrictEqual(c.messages().map((m) => [m.text, m.chat]), [
    ['before', { platform: 'slack', id: `${T1.id}-${C}`, kind: 'group', title: 'Acme #general' }],
  ]);
});

test('a mention in a never-bound channel gets the not-connected text with a code, once a minute, in its thread', async (t) => {
  const c = await setup(t);
  const first = await c.say(`<@${T1.bot}> hello?`);
  await c.say(`<@${T1.bot}> hello again?`);
  let posted = c.postedTo(T1);
  assert.strictEqual(posted.length, 1);
  const code = CODE.exec(posted[0].markdown_text)[1];
  assert.strictEqual(posted[0].markdown_text, NOT_CONNECTED(code));
  assert.strictEqual(posted[0].thread_ts, first.ts);
  c.clock.t += 61 * 1000;
  await c.say(`<@${T1.bot}> still there?`);
  posted = c.postedTo(T1);
  assert.strictEqual(posted.length, 2);
  // One live code per channel.
  assert.strictEqual(CODE.exec(posted[1].markdown_text)[1], code);
  // A plain message in an unbound channel gets nothing.
  await c.say('just chatting');
  assert.strictEqual(c.postedTo(T1).length, 2);
});

test('the bot removed from a channel (channel_left, group_left) unbinds it and drops its code', async (t) => {
  const c = await setup(t);
  const chatId = await c.bind();
  await c.post(T1, { type: 'channel_left', channel: C });
  assert.strictEqual(c.store.bindingFor('slack', chatId), null);
  assert.deepStrictEqual(c.events().at(-1), { type: 'unbound', chat: { platform: 'slack', id: chatId, kind: 'group', title: 'Acme #general' } });
  // group_left on a private channel with a code posted: the code goes away.
  await c.post(T1, { type: 'member_joined_channel', user: T1.bot, channel: 'G0PRIV', channel_type: 'G', team: T1.id });
  const code = CODE.exec(c.postedTo(T1, 'G0PRIV')[0].markdown_text)[1];
  await c.post(T1, { type: 'group_left', channel: 'G0PRIV' });
  assert.deepStrictEqual(c.claims.take(c.claims.normalize(code)), { error: 'unknown' });
});

// ---- messages -------------------------------------------------------------------

test('plain messages are context; a mention is a question with the mention stripped', async (t) => {
  const c = await setup(t);
  const chatId = await c.bind();
  await c.online();
  await c.say('morning all');
  const q = await c.say(`<@${T1.bot}> why is <@${CAROL}> sad?`);
  const [plain, question] = c.messages();
  assert.strictEqual(plain.mentioned, false);
  assert.deepStrictEqual(question, {
    type: 'message',
    chat: { platform: 'slack', id: chatId, kind: 'group', title: 'Acme #general' },
    from: { id: BOB, name: 'bobby' },
    text: 'why is @Carol sad?',
    messageId: q.ts,
    replyTo: null,
    mentioned: true,
    missed: false,
    ts: Math.round(Number(q.ts) * 1000),
  });
  // Online: an eyes reaction on the question, no text.
  assert.deepStrictEqual(c.fake.reactions.map((r) => ({ channel: r.channel, timestamp: r.timestamp, name: r.name })), [
    { channel: C, timestamp: q.ts, name: 'eyes' },
  ]);
  assert.strictEqual(c.postedTo(T1).length, 1); // the announce only
});

test('Slack mrkdwn becomes plain text', async (t) => {
  const c = await setup(t);
  await c.bind();
  await c.say(
    `hi <@${CAROL}> and <@U0NOBODY> and <@${T1.bot}>, see <#C0RANDOM|random> <#C0X> <https://a.example/x?y=1&amp;z=2|the doc> <https://b.example> <mailto:a@b.example|mail> <!here> <!channel> <!subteam^S1|@devs> &lt;b&gt; &amp;amp;`,
  );
  const [m] = c.messages();
  assert.strictEqual(
    m.text,
    'hi @Carol and @user and @OneTagAi, see #random #channel the doc (https://a.example/x?y=1&z=2) https://b.example mail (mailto:a@b.example) @here @channel @devs <b> &amp;',
  );
});

test('a mention while offline gets the offline text in its thread and missed true; idle gets the idle text', async (t) => {
  const c = await setup(t);
  await c.bind();
  const q = await c.say(`<@${T1.bot}> anyone?`);
  const notice = c.postedTo(T1).at(-1);
  assert.strictEqual(notice.markdown_text, OFFLINE);
  assert.strictEqual(notice.thread_ts, q.ts);
  assert.strictEqual(c.messages().at(-1).missed, true);
  await c.hub.poll(c.sid, 0, 0, { idleSec: 900 });
  const q2 = await c.say(`<@${T1.bot}> now?`);
  assert.strictEqual(c.postedTo(T1).at(-1).markdown_text, IDLE_TEXT);
  assert.strictEqual(c.postedTo(T1).at(-1).thread_ts, q2.ts);
  assert.strictEqual(c.messages().at(-1).missed, false);
});

test('a message in a thread the bot posted in counts as a mention, and so does a reply to the bot', async (t) => {
  const c = await setup(t);
  const chatId = await c.bind();
  await c.online();
  const q = await c.say(`<@${T1.bot}> question`);
  const sent = await c.slack.send({ chatId, replyTo: q.ts, text: 'answer' });
  assert.strictEqual(sent.ok, true);
  await c.say('follow-up without a mention', { thread_ts: q.ts });
  assert.strictEqual(c.messages().at(-1).mentioned, true);
  await c.say('in another thread', { thread_ts: c.ts() });
  assert.strictEqual(c.messages().at(-1).mentioned, false);
  await c.say('under a bot message', { thread_ts: c.ts(), extra: { parent_user_id: T1.bot } });
  assert.strictEqual(c.messages().at(-1).mentioned, true);
});

test('bot messages, our own, edits and other subtypes are ignored; thread_broadcast and file_share are read', async (t) => {
  const c = await setup(t);
  await c.bind();
  await c.say('from a bot', { extra: { bot_id: 'B1' } });
  await c.say('our own', { user: T1.bot });
  await c.say('edited', { extra: { subtype: 'message_changed' } });
  await c.say('joined', { extra: { subtype: 'channel_join' } });
  await c.say('a group dm', { channel_type: 'mpim' });
  await c.say('   ');
  await c.say('broadcast', { thread_ts: c.ts(), extra: { subtype: 'thread_broadcast' } });
  await c.say('with a file', { extra: { subtype: 'file_share' } });
  assert.deepStrictEqual(c.messages().map((m) => m.text), ['broadcast', 'with a file']);
});

test('hostile text: a connect line in code or typed escaped is neither a mention nor a connect line', async (t) => {
  const c = await setup(t);
  const code = c.groupCode();
  await c.say('`<@' + T1.bot + '> connect ' + code + '`');
  await c.say('```\n<@' + T1.bot + '> connect ' + code + '\n```');
  await c.say(`&lt;@${T1.bot}&gt; connect ${code}`);
  await c.say(`please <@${T1.bot}> connect ${code} now`);
  assert.strictEqual(c.store.bindingFor('slack', `${T1.id}-${C}`), null);
  // Only the real (mid-text) mention was a mention; it got the not-connected text.
  assert.strictEqual(c.postedTo(T1).length, 1);
  assert.match(c.postedTo(T1)[0].markdown_text, /^I'm not connected/);
  assert.deepStrictEqual(c.store.useLink(code, 'group'), { sessionId: c.sid });

  // In a bound channel the same look-alikes are context, not questions.
  const c2 = await setup(t);
  await c2.bind();
  await c2.online();
  await c2.say('`<@' + T1.bot + '> hi`');
  await c2.say(`&lt;@${T1.bot}&gt; hi`);
  assert.deepStrictEqual(c2.messages().map((m) => [m.text, m.mentioned]), [
    ['`@OneTagAi hi`', false],
    [`<@${T1.bot}> hi`, false],
  ]);
});

// ---- direct messages ---------------------------------------------------------------

test('a direct message "connect <code>" binds the DM, greets and publishes guest_joined', async (t) => {
  const c = await setup(t);
  const code = c.store.createLink(c.sid, 'dm');
  const line = await c.say(`connect ${code}`, { channel: D, channel_type: 'im' });
  const chat = { platform: 'slack', id: `${T1.id}-${D}`, kind: 'dm', title: 'bobby' };
  assert.deepStrictEqual(c.store.bindingFor('slack', chat.id), { sessionId: c.sid, kind: 'dm', title: 'bobby' });
  const greet = c.postedTo(T1, D)[0];
  assert.strictEqual(greet.markdown_text, GREET);
  assert.strictEqual(greet.thread_ts, line.ts);
  assert.deepStrictEqual(c.events().at(-1), { type: 'guest_joined', chat, from: { id: BOB, name: 'bobby' } });
  await c.online();
  await c.say('how do I log in?', { channel: D, channel_type: 'im' });
  assert.deepStrictEqual([c.messages().at(-1).mentioned, c.messages().at(-1).chat], [true, chat]);
});

test('an unbound direct message gets the no-code text once a minute', async (t) => {
  const c = await setup(t);
  await c.say('hello', { channel: D, channel_type: 'im' });
  await c.say('hello?', { channel: D, channel_type: 'im' });
  assert.deepStrictEqual(c.postedTo(T1, D).map((p) => p.markdown_text), [NO_CODE]);
});

// ---- sending -------------------------------------------------------------------------

test('a reply goes in the thread of the asked message; a ts whose thread is unknown becomes the thread', async (t) => {
  const c = await setup(t);
  const chatId = await c.bind();
  const root = c.ts();
  const inThread = await c.say(`<@${T1.bot}> q`, { thread_ts: root });
  await c.slack.send({ chatId, replyTo: inThread.ts, text: 'a1' });
  assert.strictEqual(c.postedTo(T1).at(-1).thread_ts, root);
  const unknown = '1700000000.000042';
  const res = await c.slack.send({ chatId, replyTo: unknown, text: 'a2' });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(c.postedTo(T1).at(-1).thread_ts, unknown);
  assert.match(res.messageIds[0], /^\d+\.\d+$/);
});

test('long answers are split; Markdown goes as markdown_text and cannot ping anyone', async (t) => {
  const c = await setup(t);
  const chatId = await c.bind();
  const res = await c.slack.send({ chatId, replyTo: null, text: '**bold** <!here> @channel <@U0BOB> [x](https://x.example)\n' + 'y'.repeat(9000) });
  assert.strictEqual(res.messageIds.length, 4); // the first line, then 4000 + 4000 + 1000
  const [first, ...rest] = c.postedTo(T1).slice(1);
  assert.strictEqual(first.markdown_text, '**bold** <⁠!here> @⁠channel <⁠@U0BOB> [x](https://x.example)');
  assert.ok(rest.every((p) => p.markdown_text.length <= 4000));
});

test('two workspaces with the same channel id are separate chats and use their own tokens', async (t) => {
  const c = await setup(t);
  const other = c.store.createSession({ owner: 'Zed', title: 'other' });
  const a = await c.bind(T1);
  const b = await c.bind(T2, other.id);
  assert.notStrictEqual(a, b);
  assert.strictEqual(c.store.bindingFor('slack', a).sessionId, c.sid);
  assert.strictEqual(c.store.bindingFor('slack', b).sessionId, other.id);
  await c.say('to acme', { team: T1 });
  await c.say('to beta', { team: T2 });
  assert.deepStrictEqual(c.messages(c.sid).map((m) => m.text), ['to acme']);
  assert.deepStrictEqual(c.messages(other.id).map((m) => m.text), ['to beta']);
  await c.slack.send({ chatId: a, text: 'answer a' });
  await c.slack.send({ chatId: b, text: 'answer b' });
  const sends = c.fake.callsTo('chat.postMessage').filter((x) => /^answer/.test(x.body.markdown_text));
  assert.deepStrictEqual(sends.map((x) => [x.body.markdown_text, x.token]), [
    ['answer a', T1.token],
    ['answer b', T2.token],
  ]);
});

test('uninstall removes the token and unbinds every chat of that workspace only', async (t) => {
  const c = await setup(t);
  const a = await c.bind(T1);
  const b = await c.bind(T2);
  const dm = c.store.createLink(c.sid, 'dm');
  await c.say(`connect ${dm}`, { channel: D, channel_type: 'im', team: T1 });
  delete c.fake.tokens[T1.token]; // Slack revokes the token on uninstall
  await c.post(T1, { type: 'app_uninstalled' });
  assert.deepStrictEqual(c.fake.callsTo('auth.test').map((x) => x.token), [T1.token]);
  assert.strictEqual(c.store.slackTeam(T1.id), null);
  assert.strictEqual(c.store.bindingFor('slack', a), null);
  assert.strictEqual(c.store.bindingFor('slack', `${T1.id}-${D}`), null);
  assert.ok(c.store.bindingFor('slack', b));
  assert.ok(c.store.slackTeam(T2.id));
  const unbound = c.events().filter((e) => e.type === 'unbound').map((e) => e.chat.id).sort();
  assert.deepStrictEqual(unbound, [a, `${T1.id}-${D}`].sort());
  // Events for the removed workspace are ignored.
  await c.say(`<@${T1.bot}> hello`, { team: T1 });
  assert.strictEqual(c.postedTo(T1).filter((p) => /not connected/.test(p.markdown_text)).length, 0);
});

test('tokens_revoked for the bot, or invalid_auth from the Web API, removes the workspace', async (t) => {
  const c = await setup(t);
  await c.post(T2, { type: 'tokens_revoked', tokens: { oauth: ['U0SOMEONE'] } });
  assert.ok(c.store.slackTeam(T2.id), 'a user token alone does not remove the bot');
  assert.strictEqual(c.fake.callsTo('auth.test').length, 0);
  delete c.fake.tokens[T2.token];
  await c.post(T2, { type: 'tokens_revoked', tokens: { bot: [T2.bot] } });
  assert.strictEqual(c.store.slackTeam(T2.id), null);

  const chatId = await c.bind(T1);
  delete c.fake.tokens[T1.token];
  const res = await c.slack.send({ chatId, text: 'hi' });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(c.store.slackTeam(T1.id), null);
  assert.strictEqual(c.store.bindingFor('slack', chatId), null);
  assert.strictEqual(c.events().at(-1).type, 'unbound');
});

test('not_in_channel on send unbinds that chat; a refusal mutes notices for 10 minutes', async (t) => {
  const c = await setup(t);
  const chatId = await c.bind();
  c.fake.fail('chat.postMessage', 'not_in_channel');
  assert.strictEqual((await c.slack.send({ chatId, text: 'x' })).ok, false);
  assert.strictEqual(c.store.bindingFor('slack', chatId), null);

  await c.bind();
  c.fake.fail('chat.postMessage', 'restricted_action');
  await c.slack.send({ chatId, text: 'x' });
  const count = c.fake.callsTo('chat.postMessage').length;
  await c.say(`<@${T1.bot}> hi`); // offline: the notice is muted
  assert.strictEqual(c.fake.callsTo('chat.postMessage').length, count);
  assert.strictEqual(c.fake.callsTo('reactions.add').length, 0);
  assert.strictEqual((await c.slack.send({ chatId, text: 'an answer is still tried' })).ok, true);
});

// ---- install --------------------------------------------------------------------------

async function installFlow(c, answer) {
  const res = await fetch(`${c.url}/slack/install`, { redirect: 'manual' });
  assert.strictEqual(res.status, 302);
  const to = new URL(res.headers.get('location'));
  c.fake.oauth.goodcode = answer;
  return { to, state: to.searchParams.get('state') };
}

test('install redirects to Slack with our scopes, a state and the redirect URL; the callback saves the workspace', async (t) => {
  const c = await setup(t, { install: false });
  const { to, state } = await installFlow(c, {
    ok: true,
    access_token: 'xoxb-new-token-999',
    token_type: 'bot',
    bot_user_id: 'UNEWBOT',
    app_id: 'A0APP',
    team: { id: 'T9NEW', name: 'New <Co> & "friends"' },
    is_enterprise_install: false,
  });
  assert.strictEqual(to.origin + to.pathname, 'https://slack.example/oauth/v2/authorize');
  assert.strictEqual(to.searchParams.get('client_id'), '111.222');
  assert.strictEqual(to.searchParams.get('scope'), SCOPES);
  assert.strictEqual(to.searchParams.get('redirect_uri'), `${PUBLIC}/slack/oauth`);
  assert.match(state, /^[A-Za-z0-9_-]{32}\.[A-Za-z0-9_-]{43}$/);
  const res = await fetch(`${c.url}/slack/oauth?code=goodcode&state=${state}`);
  const html = await res.text();
  assert.strictEqual(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/html/);
  assert.ok(html.includes('OneTagAi is installed in "New &lt;Co&gt; &amp; &quot;friends&quot;"'));
  assert.ok(html.includes('Invite @OneTagAi to a channel'));
  assert.ok(html.includes('npx -y onetagai connect &lt;code&gt;'));
  assert.ok(!html.includes('xoxb-'));
  assert.deepStrictEqual(c.store.slackTeam('T9NEW'), { name: 'New <Co> & "friends"', botToken: 'xoxb-new-token-999', botUserId: 'UNEWBOT' });
  const [exchange] = c.fake.callsTo('oauth.v2.access');
  assert.deepStrictEqual(exchange.body, {
    client_id: '111.222',
    client_secret: CLIENT_SECRET,
    code: 'goodcode',
    redirect_uri: `${PUBLIC}/slack/oauth`,
  });
  // The state works once.
  const again = await fetch(`${c.url}/slack/oauth?code=goodcode&state=${state}`);
  assert.strictEqual(again.status, 400);
  assert.ok(!c.logs.join('\n').includes('xoxb-'));
  assert.ok(!c.logs.join('\n').includes(CLIENT_SECRET));
  const health = await (await fetch(`${c.url}/healthz`)).text();
  assert.ok(!health.includes('xoxb-'));
});

test('unknown and expired states are refused, Slack errors are not echoed, enterprise installs are refused', async (t) => {
  const c = await setup(t, { install: false });
  const unknown = await fetch(`${c.url}/slack/oauth?code=goodcode&state=${'0'.repeat(32)}`);
  assert.strictEqual(unknown.status, 400);
  const missing = await fetch(`${c.url}/slack/oauth?code=goodcode`);
  assert.strictEqual(missing.status, 400);

  const { state } = await installFlow(c, { ok: true, access_token: 'xoxb-1', bot_user_id: 'UB', team: { id: 'TX', name: 'X' } });
  c.clock.t += 11 * 60 * 1000;
  const expired = await fetch(`${c.url}/slack/oauth?code=goodcode&state=${state}`);
  assert.strictEqual(expired.status, 400);
  assert.strictEqual(c.fake.callsTo('oauth.v2.access').length, 0);

  const second = await installFlow(c, { ok: true, access_token: 'xoxb-1', bot_user_id: 'UB', team: { id: 'TX', name: 'X' } });
  const bad = await fetch(`${c.url}/slack/oauth?code=wrongcode&state=${second.state}`);
  const badHtml = await bad.text();
  assert.strictEqual(bad.status, 400);
  assert.ok(!badHtml.includes('invalid_code'));

  const ent = await installFlow(c, {
    ok: true,
    access_token: 'xoxb-ent',
    bot_user_id: 'UB',
    team: null,
    enterprise: { id: 'E1', name: 'Ent' },
    is_enterprise_install: true,
  });
  const entRes = await fetch(`${c.url}/slack/oauth?code=goodcode&state=${ent.state}`);
  assert.strictEqual(entRes.status, 400);
  const entHtml = await entRes.text();
  assert.match(entHtml, /Enterprise/);
  assert.ok(!entHtml.includes('xoxb-ent'));
  // The token Slack just issued is handed back.
  assert.deepStrictEqual(c.fake.callsTo('auth.revoke').map((x) => x.token), ['xoxb-ent']);
  assert.ok(!c.logs.join('\n').includes('xoxb-ent'));
  assert.deepStrictEqual(c.store.slackTeams(), []);
});

test('links: the install URL on the relay, and connect lines for both kinds', async (t) => {
  const c = await setup(t);
  assert.strictEqual(c.slack.linkFor('abc', 'group'), `${PUBLIC}/slack/install`);
  assert.strictEqual(c.slack.sayFor('abc', 'group'), '@OneTagAi connect abc');
  assert.strictEqual(c.slack.sayFor('abc', 'dm'), 'connect abc');
  assert.strictEqual(c.slack.botName(), 'OneTagAi');
  assert.strictEqual(c.slack.state(), 'ready');
  const res = await fetch(`${c.url}/v1/sessions/${c.sid}/links`, {
    method: 'POST',
    headers: { authorization: `Bearer ${c.secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ platform: 'slack', kind: 'group' }),
  });
  const link = await res.json();
  assert.strictEqual(link.url, `${PUBLIC}/slack/install`);
  assert.match(link.say, /^@OneTagAi connect [0-9a-f]{32}$/);
  assert.strictEqual(link.botName, 'OneTagAi');
  const unknown = await fetch(`${c.url}/slack/nothing`);
  assert.strictEqual(unknown.status, 404);
});

test('no message text or token reaches the log', async (t) => {
  const c = await setup(t);
  const chatId = await c.bind();
  await c.say(`<@${T1.bot}> secret plans 42`);
  c.fake.fail('chat.postMessage', 'msg_too_long');
  await c.slack.send({ chatId, text: 'the answer 43' });
  const logs = c.logs.join('\n');
  for (const s of ['secret plans', 'the answer', T1.token, T2.token, SECRET]) assert.ok(!logs.includes(s), s);
});

// ---- fix wave ------------------------------------------------------------------

test('a forged or tampered state is refused, and 5000 installs do not invalidate an earlier state', async (t) => {
  const c = await setup(t, { install: false });
  const { state } = await installFlow(c, { ok: true, access_token: 'xoxb-ok', bot_user_id: 'UB', team: { id: 'TOK', name: 'Ok' } });
  for (let i = 0; i < 5000; i++) await c.slack.handleHttp({ method: 'GET', resume() {} }, { writeHead() {}, end() {} }, new URL('http://x/slack/install'));
  const [body, mac] = state.split('.');
  const flipped = (body[0] === 'A' ? 'B' : 'A') + body.slice(1);
  for (const bad of [`${flipped}.${mac}`, `${body}.${'A'.repeat(43)}`, body, `${state}x`]) {
    assert.strictEqual((await fetch(`${c.url}/slack/oauth?code=goodcode&state=${encodeURIComponent(bad)}`)).status, 400, bad);
  }
  const res = await fetch(`${c.url}/slack/oauth?code=goodcode&state=${state}`);
  assert.strictEqual(res.status, 200);
  assert.ok(c.store.slackTeam('TOK'));
  // A state signed with another app's secret is refused.
  const other = await setup(t, { install: false, slackOptions: { clientSecret: 'another-apps-secret' } });
  const foreign = (await installFlow(other, {})).state;
  assert.strictEqual((await fetch(`${c.url}/slack/oauth?code=goodcode&state=${foreign}`)).status, 400);
});

test('the four base64url spellings of one state are one state; a callback without code does not use it up', async (t) => {
  const c = await setup(t, { install: false });
  const { state } = await installFlow(c, { ok: true, access_token: 'xoxb-ok', bot_user_id: 'UB', team: { id: 'TOK', name: 'Ok' } });
  const ABC = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const last = ABC.indexOf(state.at(-1));
  const spellings = [0, 1, 2, 3].map((bits) => state.slice(0, -1) + ABC[(last & ~3) | bits]);
  assert.ok(spellings.includes(state));
  // Without a code (the user pressed Cancel) the state stays good.
  assert.strictEqual((await fetch(`${c.url}/slack/oauth?state=${state}`)).status, 400);
  assert.strictEqual((await fetch(`${c.url}/slack/oauth?state=${state}&code=${'x'.repeat(513)}`)).status, 400);
  for (const s of spellings.filter((v) => v !== state)) assert.strictEqual((await fetch(`${c.url}/slack/oauth?code=goodcode&state=${s}`)).status, 400, s);
  assert.strictEqual((await fetch(`${c.url}/slack/oauth?code=goodcode&state=${state}`)).status, 200);
  for (const s of spellings) assert.strictEqual((await fetch(`${c.url}/slack/oauth?code=goodcode&state=${s}`)).status, 400, s);
  assert.strictEqual(c.fake.callsTo('oauth.v2.access').length, 1);
});

test('a full used-state set forgets its oldest entry instead of refusing installs', async (t) => {
  const c = await setup(t, { install: false, slackOptions: { maxUsedStates: 3 } });
  const answer = { ok: true, access_token: 'xoxb-ok', bot_user_id: 'UB', team: { id: 'TOK', name: 'Ok' } };
  const states = [];
  for (let i = 0; i < 4; i++) {
    const { state } = await installFlow(c, answer);
    states.push(state);
    assert.strictEqual((await fetch(`${c.url}/slack/oauth?code=goodcode&state=${state}`)).status, 200, `install ${i}`);
  }
  for (const s of states.slice(1)) assert.strictEqual((await fetch(`${c.url}/slack/oauth?code=goodcode&state=${s}`)).status, 400);
  // The oldest is forgotten; a replay only reaches Slack, whose codes work once.
  assert.strictEqual((await fetch(`${c.url}/slack/oauth?code=goodcode&state=${states[0]}`)).status, 200);
});

test('app_uninstalled or tokens_revoked for a workspace whose token still works (reinstalled) keeps it', async (t) => {
  const c = await setup(t);
  const chatId = await c.bind(T1);
  await c.post(T1, { type: 'app_uninstalled' });
  await c.post(T1, { type: 'tokens_revoked', tokens: { bot: [T1.bot] } });
  assert.strictEqual(c.fake.callsTo('auth.test').length, 2);
  assert.ok(c.store.slackTeam(T1.id));
  assert.ok(c.store.bindingFor('slack', chatId));
  assert.ok(!c.events().some((e) => e.type === 'unbound'));
  // Another error (rate limit, network) keeps it too.
  c.fake.rateLimitOnce('auth.test', 30);
  await c.post(T1, { type: 'app_uninstalled' });
  assert.ok(c.store.slackTeam(T1.id));
});

// Timers the test fires by hand.
function fakeTimers() {
  const all = [];
  return {
    all,
    live: () => all.filter((h) => !h.cleared && !h.fired),
    setTimer(fn, ms) {
      const h = { fn, ms, unref() { h.unrefd = true; return h; } };
      all.push(h);
      return h;
    },
    clearTimer(h) {
      if (h) h.cleared = true;
    },
    fire(h) {
      h.fired = true;
      h.fn();
    },
  };
}

test('auth.test failing for another reason is retried at 1, 5 and 30 minutes, then given up', async (t) => {
  const timers = fakeTimers();
  const c = await setup(t, { slackOptions: { setTimer: timers.setTimer, clearTimer: timers.clearTimer } });
  const chatId = await c.bind(T1);
  for (let i = 0; i < 4; i++) c.fake.fail('auth.test', 'fatal_error');
  await c.post(T1, { type: 'app_uninstalled' });
  const waits = [];
  while (timers.live().length) {
    const [h] = timers.live();
    assert.strictEqual(timers.live().length, 1);
    assert.ok(h.unrefd);
    waits.push(h.ms);
    timers.fire(h);
    await c.slack.idle();
  }
  assert.deepStrictEqual(waits, [60e3, 300e3, 1800e3]);
  assert.strictEqual(c.fake.callsTo('auth.test').length, 4);
  assert.ok(c.store.slackTeam(T1.id));
  assert.ok(c.store.bindingFor('slack', chatId));
});

test('a retried auth.test stops at the first success, and removes the workspace at the first auth error', async (t) => {
  const timers = fakeTimers();
  const c = await setup(t, { slackOptions: { setTimer: timers.setTimer, clearTimer: timers.clearTimer } });
  const chatId = await c.bind(T1);
  c.fake.fail('auth.test', 'fatal_error');
  await c.post(T1, { type: 'app_uninstalled' });
  timers.fire(timers.live()[0]);
  await c.slack.idle();
  assert.strictEqual(timers.live().length, 0);
  assert.strictEqual(c.fake.callsTo('auth.test').length, 2);
  assert.ok(c.store.slackTeam(T1.id));

  c.fake.fail('auth.test', 'fatal_error');
  c.fake.fail('auth.test', 'invalid_auth');
  await c.post(T1, { type: 'tokens_revoked', tokens: { bot: [T1.bot] } });
  assert.strictEqual(timers.live().length, 1);
  timers.fire(timers.live()[0]);
  await c.slack.idle();
  assert.strictEqual(timers.live().length, 0);
  assert.ok(!c.store.slackTeam(T1.id));
  assert.ok(!c.store.bindingFor('slack', chatId));
  assert.ok(c.events().some((e) => e.type === 'unbound'));
});

test('stop() cancels a pending auth.test retry', async (t) => {
  const timers = fakeTimers();
  const c = await setup(t, { slackOptions: { setTimer: timers.setTimer, clearTimer: timers.clearTimer } });
  c.fake.fail('auth.test', 'fatal_error');
  await c.post(T1, { type: 'app_uninstalled' });
  const [h] = timers.live();
  assert.ok(h);
  await c.slack.stop();
  assert.ok(h.cleared);
});

test('start() checks every stored workspace in the background, one at a time, and removes those whose token is dead', async (t) => {
  const c = await setup(t);
  c.store.saveSlackTeam('T3GONE', { name: 'Gone', botToken: 'xoxb-gone', botUserId: 'UBOT3' });
  const chatId = await c.bind(T1);
  const calls = [];
  let active = 0;
  let maxActive = 0;
  let release;
  const gate = new Promise((r) => (release = r));
  const api = {
    async call(method, body, options) {
      calls.push({ method, token: options.token, retries: options.retries });
      maxActive = Math.max(maxActive, ++active);
      await gate;
      active--;
      if (options.token === T1.token) throw Object.assign(new Error('x'), { code: 'invalid_auth' });
      if (options.token === T2.token) throw Object.assign(new Error('x'), { code: 'fatal_error' });
      return { ok: true };
    },
  };
  const slack = createSlack({
    clientId: '111.222',
    clientSecret: CLIENT_SECRET,
    signingSecret: SECRET,
    publicUrl: PUBLIC,
    store: c.store,
    hub: c.hub,
    limiter: createLimiter({ now: () => c.clock.t }),
    claims: c.claims,
    now: () => c.clock.t,
    log: () => {},
    api,
  });
  t.after(() => slack.stop());
  await slack.start(); // returns while the first check is still waiting
  assert.strictEqual(calls.length, 1);
  release();
  await slack.idle();
  assert.deepStrictEqual(
    calls,
    [T1.token, T2.token, 'xoxb-gone'].map((token) => ({ method: 'auth.test', token, retries: 0 })),
  );
  assert.strictEqual(maxActive, 1);
  assert.ok(!c.store.slackTeam(T1.id));
  assert.ok(!c.store.bindingFor('slack', chatId));
  assert.ok(c.store.slackTeam(T2.id));
  assert.ok(c.store.slackTeam('T3GONE'));
});

test('invalid_auth from a call made with a token that a reinstall has since replaced keeps the workspace', async (t) => {
  const c = await setup(t);
  const chatId = await c.bind(T1);
  c.fake.tokens['xoxb-acme-new'] = { teamId: T1.id, botUserId: T1.bot };
  c.fake.respond('chat.postMessage', () => {
    // The reinstall lands while this call is in flight.
    c.store.saveSlackTeam(T1.id, { name: T1.name, botToken: 'xoxb-acme-new', botUserId: T1.bot });
    return { status: 200, body: { ok: false, error: 'invalid_auth' } };
  });
  assert.strictEqual((await c.slack.send({ chatId, text: 'x' })).ok, false);
  assert.strictEqual(c.store.slackTeam(T1.id).botToken, 'xoxb-acme-new');
  assert.ok(c.store.bindingFor('slack', chatId));
});

// Slack Connect: the same channel, shared between T1 and T2.
const sharedEvent = (c, team, event, other) => ({
  token: 'legacy',
  team_id: other.id, // the envelope names the other organization's workspace
  api_app_id: 'A0APP',
  event,
  type: 'event_callback',
  event_id: `EvShared${Math.random()}`,
  event_time: Math.floor(c.clock.t / 1000),
  authorizations: [{ team_id: team.id, user_id: team.bot, is_bot: true, is_enterprise_install: false }],
  is_ext_shared_channel: true,
});

async function postShared(c, team, event, other = team === T1 ? T2 : T1) {
  const res = await postEvent(c.url, sharedEvent(c, team, event, other), { secret: SECRET, timestamp: Math.floor(c.clock.t / 1000) });
  assert.strictEqual(res.status, 200);
  await c.slack.idle();
}

test('in a channel shared with another organization nothing is delivered, coded or bound; a mention gets one short answer', async (t) => {
  const c = await setup(t);
  const SHARED = "I don't work in channels shared with another organization yet.";
  await postShared(c, T2, { type: 'member_joined_channel', user: T2.bot, channel: C, channel_type: 'C', team: T2.id });
  assert.strictEqual(c.postedTo(T2).length, 0, 'no code when the bot joins a shared channel');
  const plain = c.msg('hello from the other org');
  await postShared(c, T2, plain);
  const q = c.msg(`<@${T2.bot}> help?`);
  await postShared(c, T2, q);
  await postShared(c, T2, c.msg(`<@${T2.bot}> again?`));
  const code = c.groupCode();
  await postShared(c, T2, c.msg(`<@${T2.bot}> connect ${code}`));
  assert.strictEqual(c.published.length, 0);
  assert.strictEqual(c.store.bindingFor('slack', `${T2.id}-${C}`), null);
  const posted = c.postedTo(T2);
  assert.deepStrictEqual(posted.map((p) => [p.markdown_text, p.thread_ts]), [[SHARED, q.ts]]);
  assert.deepStrictEqual(c.store.useLink(code, 'group'), { sessionId: c.sid }, 'the connect line did not use the code');
  // Ten minutes later it answers again.
  c.clock.t += 10 * 60 * 1000 + 1;
  await postShared(c, T2, c.msg(`<@${T2.bot}> still?`));
  assert.strictEqual(c.postedTo(T2).length, 2);
  // An envelope team that differs from the authorization counts as shared too.
  const e = c.msg(`<@${T1.bot}> hi`);
  const payload = { ...sharedEvent(c, T1, e, T2), is_ext_shared_channel: undefined };
  await postEvent(c.url, payload, { secret: SECRET, timestamp: Math.floor(c.clock.t / 1000) });
  await c.slack.idle();
  assert.strictEqual(c.published.length, 0);
  assert.deepStrictEqual(c.postedTo(T1).map((p) => p.markdown_text), [SHARED]);
});

test('a bound channel that becomes shared is unbound once, with one notice, and the session can no longer post there', async (t) => {
  const c = await setup(t);
  const SHARED = "I don't work in channels shared with another organization yet.";
  const chatId = await c.bind(T1);
  const before = c.postedTo(T1).length;
  await postShared(c, T1, c.msg('now shared'));
  await postShared(c, T1, c.msg(`<@${T1.bot}> still there?`));
  assert.ok(!c.store.bindingFor('slack', chatId));
  assert.deepStrictEqual(
    c.events().filter((e) => e.type === 'unbound').map((e) => e.chat.id),
    [chatId],
  );
  assert.deepStrictEqual(c.postedTo(T1).slice(before).map((p) => [p.markdown_text, p.thread_ts]), [[SHARED, undefined]]);
  assert.strictEqual(c.messages().length, 0, 'nothing from the shared channel reaches the session');
  const res = await fetch(`${c.url}/v1/sessions/${c.sid}/send`, {
    method: 'POST',
    headers: { authorization: `Bearer ${c.secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ platform: 'slack', chatId, text: 'leak' }),
  });
  assert.strictEqual(res.status, 403);
  assert.ok(!c.postedTo(T1).some((p) => p.markdown_text === 'leak'));
});

test('a code posted before a channel became shared is dropped; two installs never bind a shared channel twice', async (t) => {
  const c = await setup(t);
  await c.post(T1, { type: 'member_joined_channel', user: T1.bot, channel: C, channel_type: 'C', team: T1.id });
  const code = CODE.exec(c.postedTo(T1)[0].markdown_text)[1];
  await postShared(c, T1, c.msg('now shared'));
  assert.deepStrictEqual(c.claims.take(c.claims.normalize(code)), { error: 'unknown' });
  const other = c.store.createSession({ owner: 'Zed', title: 'z' });
  for (const [team, sid] of [[T1, c.sid], [T2, other.id]]) {
    const link = c.store.createLink(sid, 'group');
    await postShared(c, team, c.msg(`<@${team.bot}> connect ${link}`));
  }
  assert.strictEqual(c.store.bindingsOn('slack').length, 0);
});

test('names: at most 5 lookups per message, the author first; failures are cached; a 429 does not delay the message', async (t) => {
  const c = await setup(t);
  await c.bind();
  await c.say('hi'); // Bob's name is now known
  const before = c.fake.callsTo('users.info').length;
  const ids = ['U0F1', 'U0F2', 'U0F3', 'U0F4', 'U0F5', 'U0F6'];
  const text = ids.map((id) => `<@${id}>`).join(' ');
  await c.say(text);
  assert.strictEqual(c.fake.callsTo('users.info').length - before, 5);
  assert.strictEqual(c.messages().at(-1).text, '@user @user @user @user @user @user');
  const mid = c.fake.callsTo('users.info').length;
  await c.say(ids.slice(0, 5).map((id) => `<@${id}>`).join(' '));
  assert.strictEqual(c.fake.callsTo('users.info').length, mid, 'failed lookups are not repeated');
  // A new author with 5 unknown mentions: the author's lookup counts, so 4 mentions are tried.
  await c.say('<@U0G1> <@U0G2> <@U0G3> <@U0G4> <@U0G5>', { user: CAROL });
  assert.strictEqual(c.fake.callsTo('users.info').length - mid, 5);
  assert.strictEqual(c.messages().at(-1).from.name, 'Carol');
  // After 10 minutes a failed name is tried again.
  c.clock.t += 10 * 60 * 1000 + 1;
  await c.say('<@U0F1>');
  assert.strictEqual(c.fake.callsTo('users.info').length - mid, 6);

  c.fake.rateLimitOnce('users.info', 30);
  c.fake.users[`${T1.id}:U0NEW`] = { id: 'U0NEW', name: 'new', profile: { display_name: 'Newt' } };
  const started = Date.now();
  await c.say('rate limited', { user: 'U0NEW' });
  assert.ok(Date.now() - started < 5000);
  assert.deepStrictEqual(c.messages().at(-1).from, { id: 'U0NEW', name: 'someone' });
});

test('a failed channel lookup is cached and the title falls back to the channel id', async (t) => {
  const c = await setup(t);
  c.fake.fail('conversations.info', 'internal_error');
  await c.say(`<@${T1.bot}> hi`, { channel: 'C0UNKNOWN' });
  await c.say(`<@${T1.bot}> hi`, { channel: 'C0UNKNOWN' });
  assert.strictEqual(c.fake.callsTo('conversations.info').filter((x) => x.body.channel === 'C0UNKNOWN').length, 1);
});

test('code is sent byte for byte except Slack pings; an escaped backtick does not open code', async (t) => {
  const c = await setup(t);
  const chatId = await c.bind();
  const J = '⁠';
  const text = [
    '<!here> see:',
    '```html',
    '<!DOCTYPE html>',
    '<!-- note --> a <b> & <@someone> <#general>',
    '<!here> <!channel|x> <!everyone> <!subteam^S1> <@U1AB> <@W2> <#C9|x> @channel',
    '```',
    'and `<!channel> <!-- k -->` too; \\`<!-- e -->\\` is text, \\\\`<!-- c -->` is code',
  ].join('\n');
  await c.slack.send({ chatId, text });
  assert.strictEqual(
    c.postedTo(T1).at(-1).markdown_text,
    [
      `<${J}!here> see:`,
      '```html',
      '<!DOCTYPE html>',
      '<!-- note --> a <b> & <@someone> <#general>',
      `<${J}!here> <${J}!channel|x> <${J}!everyone> <${J}!subteam^S1> <${J}@U1AB> <${J}@W2> <${J}#C9|x> @channel`,
      '```',
      `and \`<${J}!channel> <!-- k -->\` too; \\\`<${J}!-- e -->\\\` is text, \\\\\`<!-- c -->\` is code`,
    ].join('\n'),
  );
});

test('plainText sends escaped mrkdwn as text, with bold and links converted outside code', async (t) => {
  const c = await setup(t, { slackOptions: { plainText: true } });
  const chatId = await c.bind();
  const notice = c.postedTo(T1)[0];
  assert.strictEqual(notice.text, ANNOUNCE);
  assert.strictEqual(notice.markdown_text, undefined);
  await c.slack.send({ chatId, text: '**Bold** a < b & c > d <!here> [the doc](https://x.example/a?b=1&c=2) `**not** <b>`' });
  const p = c.postedTo(T1).at(-1);
  assert.strictEqual(p.text, '*Bold* a &lt; b &amp; c &gt; d &lt;!here&gt; <https://x.example/a?b=1&amp;c=2|the doc> `**not** &lt;b&gt;`');
  assert.strictEqual(p.markdown_text, undefined);
  assert.strictEqual(p.link_names, undefined);
  assert.strictEqual(p.unfurl_links, false);
});

test('an oversized events body gets 413 with connection: close', async (t) => {
  const c = await setup(t);
  const http = require('node:http');
  const { port } = new URL(c.url);
  const res = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/slack/events', headers: { 'content-length': 300 * 1024 } }, resolve);
    req.on('error', reject);
    req.write('x'.repeat(1024)); // the rest never comes
  });
  assert.strictEqual(res.statusCode, 413);
  assert.strictEqual(res.headers.connection, 'close');
  res.resume();
});

// ---- language ------------------------------------------------------------------

const { textsFor } = require('../lib/relay/texts');
const ZH = textsFor('zh-Hans');

test('a zh-CN user gets the Chinese not-connected text; the announce after the claim follows the channel', async (t) => {
  const c = await setup(t);
  c.fake.users[`${T1.id}:${BOB}`].locale = 'zh-CN';
  await c.say(`<@${T1.bot}> hello?`);
  const [posted] = c.postedTo(T1);
  const code = CODE.exec(posted.markdown_text)[1];
  assert.strictEqual(posted.markdown_text, ZH.SLACK_TEXT.notConnected(code));
  // The locale comes with the name: users.info asked for it, and it is cached.
  const calls = c.fake.callsTo('users.info');
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(String(calls[0].body.include_locale), 'true');
  assert.strictEqual(c.store.chatLang('slack', `${T1.id}-${C}`), 'zh-Hans');
  const res = await fetch(`${c.url}/v1/sessions/${c.sid}/claims`, {
    method: 'POST',
    headers: { authorization: `Bearer ${c.secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  assert.strictEqual(res.status, 200);
  await c.slack.idle();
  const session = c.store.getSession(c.sid);
  assert.strictEqual(c.postedTo(T1)[1].markdown_text, ZH.SLACK_TEXT.announce(session, 'OneTagAi'));
  // Replies to a person follow that person: Carol has no locale.
  c.clock.t += 61 * 1000;
  await c.say(`<@${T1.bot}> question`, { user: CAROL });
  assert.strictEqual(c.postedTo(T1)[2].markdown_text, OFFLINE);
  await c.say(`<@${T1.bot}> question`);
  assert.strictEqual(c.fake.callsTo('users.info').length, 2, 'no extra lookups');
});

test('the join text uses the inviter\'s locale; a user without a locale gets English', async (t) => {
  const c = await setup(t);
  c.fake.users[`${T1.id}:${BOB}`].locale = 'zh-TW';
  await c.post(T1, { type: 'member_joined_channel', user: T1.bot, inviter: BOB, channel: C, channel_type: 'C', team: T1.id });
  const code = CODE.exec(c.postedTo(T1)[0].markdown_text)[1];
  assert.strictEqual(c.postedTo(T1)[0].markdown_text, ZH.SLACK_TEXT.joined(code));
  assert.strictEqual(c.store.chatLang('slack', `${T1.id}-${C}`), 'zh-Hans');
  await c.post(T2, { type: 'member_joined_channel', user: T2.bot, inviter: CAROL, channel: C, channel_type: 'C', team: T2.id });
  assert.strictEqual(c.postedTo(T2)[0].markdown_text, JOINED(CODE.exec(c.postedTo(T2)[0].markdown_text)[1]));
  // Leaving the channel forgets its language.
  await c.post(T1, { type: 'channel_left', channel: C });
  assert.strictEqual(c.store.chatLang('slack', `${T1.id}-${C}`), 'en');
});

test('a join without an inviter uses the channel\'s stored language', async (t) => {
  const c = await setup(t);
  c.store.setChatLang('slack', `${T1.id}-${C}`, 'zh-Hans');
  await c.post(T1, { type: 'member_joined_channel', user: T1.bot, channel: C, channel_type: 'C', team: T1.id });
  const text = c.postedTo(T1)[0].markdown_text;
  assert.strictEqual(text, ZH.SLACK_TEXT.joined(CODE.exec(text)[1]));
  assert.strictEqual(c.fake.callsTo('users.info').length, 0);
});

// ---- overheard messages --------------------------------------------------------

const MENTIONS_ONLY = 'Mentions only: the session answers here only when someone mentions me or replies to me. To have it answer whenever a message is meant for it, send @OneTagAi listen';
const LISTENING = 'Listening: the session looks at every message here and answers when one is meant for it. Mentioning me always works. For mentions only, send @OneTagAi mentions only';
const NO_MENTIONS = 'Only the person who added me or a workspace admin can change this.';
const postedText = (p) => p.markdown_text ?? p.text;

test('unmentioned channel messages reach a capable session as one overheard event, with no new API call', async (t) => {
  const c = await setup(t);
  await c.bind();
  await c.listen();
  await c.say('warm up'); // the author's name is cached now
  c.timers.advance(30000);
  assert.strictEqual((await c.overheard()).length, 1);
  const calls = c.fake.calls.length;
  const a = await c.say('who broke main?');
  c.timers.advance(2000);
  const b = await c.say('no idea', { user: CAROL });
  c.timers.advance(3999);
  assert.deepStrictEqual(await c.overheard(), []);
  c.timers.advance(1);
  const evs = await c.overheard();
  assert.strictEqual(evs.length, 1);
  const ev = evs[0];
  assert.deepStrictEqual(ev.messageIds, [a.ts, b.ts]);
  assert.strictEqual(ev.messageId, b.ts);
  assert.strictEqual(ev.chat.id, `${T1.id}-${C}`);
  // Only Carol's name lookup (first time seen); nothing per overheard message.
  assert.deepStrictEqual(c.fake.calls.slice(calls).map((x) => x.method), ['users.info']);
  // No reaction, no bot text.
  assert.deepStrictEqual(c.fake.calls.filter((x) => x.method === 'reactions.add'), []);
  assert.deepStrictEqual(c.postedTo(T1).map(postedText), [ANNOUNCE]);
  // A reply to it answers the last message, in its thread.
  const res = await c.slack.send({ chatId: `${T1.id}-${C}`, replyTo: ev.messageId, text: 'answer' });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(c.postedTo(T1).at(-1).thread_ts, b.ts);
});

test('a mention during the window is delivered at once and absorbs the held messages', async (t) => {
  const c = await setup(t);
  await c.bind();
  await c.listen();
  await c.say('build is red');
  await c.say(`<@${T1.bot}> why?`);
  c.timers.advance(30000);
  assert.deepStrictEqual(await c.overheard(), []);
  assert.strictEqual(c.messages().find((e) => e.mentioned).text, 'why?');
});

test('old CLIs, offline sessions, bots, edits and DMs never get overheard events; no bot text', async (t) => {
  const c = await setup(t);
  await c.bind();
  await c.online(); // an old CLI: no flag
  await c.say('hello');
  c.timers.advance(30000);
  await c.listen();
  await c.say('beep', { extra: { bot_id: 'B1' } });
  await c.say('edited', { extra: { subtype: 'message_changed' } });
  await c.say(`<@${T1.bot}> hi`, { channel: D, channel_type: 'im' });
  c.timers.advance(30000);
  c.clock.t += 60_000; // offline
  await c.say('anyone?');
  c.timers.advance(30000);
  assert.deepStrictEqual(await c.overheard(), []);
  assert.ok(!c.postedTo(T1).some((p) => postedText(p) === OFFLINE));
});

test('"@OneTagAi mentions only" / "listen": the inviter or a workspace admin may switch; others are refused', async (t) => {
  const c = await setup(t);
  await c.post(T1, { type: 'member_joined_channel', user: T1.bot, channel: C, channel_type: 'C', inviter: BOB });
  await c.bind();
  await c.say(`<@${T1.bot}> mentions only`, { user: CAROL });
  assert.strictEqual(postedText(c.postedTo(T1).at(-1)), NO_MENTIONS);
  assert.strictEqual(c.store.mentionsOnly('slack', `${T1.id}-${C}`), false);
  await c.say(`<@${T1.bot}> Mentions only`);
  assert.strictEqual(postedText(c.postedTo(T1).at(-1)), MENTIONS_ONLY);
  assert.strictEqual(c.store.mentionsOnly('slack', `${T1.id}-${C}`), true);
  await c.listen();
  await c.say('just chatting');
  c.timers.advance(30000);
  assert.deepStrictEqual(await c.overheard(), []);
  c.fake.users[`${T1.id}:U0ADMIN`] = { id: 'U0ADMIN', name: 'admin', is_admin: true, profile: { display_name: 'Ad' } };
  await c.say(`<@${T1.bot}> listen`, { user: 'U0ADMIN' });
  assert.strictEqual(postedText(c.postedTo(T1).at(-1)), LISTENING);
  assert.strictEqual(c.store.mentionsOnly('slack', `${T1.id}-${C}`), false);
  assert.ok(!c.messages().some((e) => /mentions only|listen/i.test(e.text)));
});

test('switching to mentions only drops what is held and tells the CLI', async (t) => {
  const c = await setup(t);
  await c.post(T1, { type: 'member_joined_channel', user: T1.bot, channel: C, channel_type: 'C', inviter: BOB });
  await c.bind();
  await c.listen();
  await c.say('held for a moment', { user: CAROL });
  await c.say(`<@${T1.bot}> mentions only`);
  c.timers.advance(30000);
  const evs = (await c.hub.poll(c.sid, 0, 0, { overheard: true })).events;
  assert.deepStrictEqual(evs.filter((e) => e.type === 'overheard'), []);
  assert.strictEqual(evs.filter((e) => e.type === 'overheard_off').length, 1);
});

test('a workspace admin who did not invite the bot may switch both ways; the admin flag is checked again after 5 minutes', async (t) => {
  const c = await setup(t);
  await c.post(T1, { type: 'member_joined_channel', user: T1.bot, channel: C, channel_type: 'C', inviter: BOB });
  await c.bind();
  c.fake.users[`${T1.id}:U0ADMIN`] = { id: 'U0ADMIN', name: 'admin', is_owner: true, profile: { display_name: 'Ad' } };
  await c.say(`<@${T1.bot}> mentions only`, { user: 'U0ADMIN' });
  assert.strictEqual(postedText(c.postedTo(T1).at(-1)), MENTIONS_ONLY);
  await c.say(`<@${T1.bot}> listen`, { user: 'U0ADMIN' });
  assert.strictEqual(postedText(c.postedTo(T1).at(-1)), LISTENING);
  assert.strictEqual(c.store.mentionsOnly('slack', `${T1.id}-${C}`), false);
  // No longer an admin: within 5 minutes the cached flag holds, after that it is looked up again.
  c.fake.users[`${T1.id}:U0ADMIN`].is_owner = false;
  const lookups = () => c.fake.calls.filter((x) => x.method === 'users.info').length;
  c.clock.t += 5 * 60 * 1000 + 1;
  const before = lookups();
  await c.say(`<@${T1.bot}> mentions only`, { user: 'U0ADMIN' });
  assert.strictEqual(lookups(), before + 1);
  assert.strictEqual(postedText(c.postedTo(T1).at(-1)), NO_MENTIONS);
  assert.strictEqual(c.store.mentionsOnly('slack', `${T1.id}-${C}`), false);
});
