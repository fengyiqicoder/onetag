'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { createSlackApi } = require('../lib/relay/slack-api');
const { createFakeSlack } = require('./fake-slack');

const TOKEN = 'xoxb-secret-token-1';

async function setup(t, opts = {}) {
  const fake = await createFakeSlack();
  fake.tokens[TOKEN] = { teamId: 'T1', botUserId: 'UBOT' };
  t.after(() => fake.close());
  const logs = [];
  const slept = [];
  const api = createSlackApi({
    apiBase: fake.url + '/api',
    sleep: async (ms) => slept.push(ms),
    log: (...a) => logs.push(a.join(' ')),
    ...opts,
  });
  return { fake, api, logs, slept };
}

test('a call posts JSON with the bearer token and returns the answer', async (t) => {
  const { fake, api } = await setup(t);
  const res = await api.call('chat.postMessage', { channel: 'C1', markdown_text: 'hi' }, { token: TOKEN });
  assert.strictEqual(res.ok, true);
  const [c] = fake.callsTo('chat.postMessage');
  assert.strictEqual(c.headers.authorization, `Bearer ${TOKEN}`);
  assert.match(c.headers['content-type'], /^application\/json/);
  assert.deepStrictEqual(c.body, { channel: 'C1', markdown_text: 'hi' });
});

test('read methods go as a form with the bearer token (Slack ignores a JSON body there)', async (t) => {
  const { fake, api } = await setup(t);
  await api.call('users.info', { user: 'U1' }, { token: TOKEN }).catch(() => {});
  const [c] = fake.callsTo('users.info');
  assert.strictEqual(c.headers.authorization, `Bearer ${TOKEN}`);
  assert.match(c.headers['content-type'], /^application\/x-www-form-urlencoded/);
  assert.deepStrictEqual(c.body, { user: 'U1' });
});

test('oauth.v2.access goes as a form without a token', async (t) => {
  const { fake, api } = await setup(t);
  fake.oauth.abc = { ok: true, access_token: 'xoxb-new' };
  const res = await api.call('oauth.v2.access', { client_id: 'id', client_secret: 's', code: 'abc', redirect_uri: 'https://x/slack/oauth' }, { form: true });
  assert.strictEqual(res.access_token, 'xoxb-new');
  const [c] = fake.callsTo('oauth.v2.access');
  assert.strictEqual(c.headers.authorization, undefined);
  assert.deepStrictEqual(c.body, { client_id: 'id', client_secret: 's', code: 'abc', redirect_uri: 'https://x/slack/oauth' });
});

test('ok false throws with the Slack error code and no token in the message', async (t) => {
  const { fake, api } = await setup(t);
  fake.fail('chat.postMessage', 'not_in_channel');
  await assert.rejects(api.call('chat.postMessage', { channel: 'C1' }, { token: TOKEN }), (err) => {
    assert.strictEqual(err.code, 'not_in_channel');
    assert.ok(!err.message.includes(TOKEN));
    return true;
  });
  await assert.rejects(api.call('auth.test', {}, { token: 'xoxb-unknown' }), (err) => err.code === 'invalid_auth');
});

test('a 429 waits Retry-After seconds and retries', async (t) => {
  const { fake, api, slept } = await setup(t);
  fake.rateLimitOnce('chat.postMessage', 2);
  const res = await api.call('chat.postMessage', { channel: 'C1' }, { token: TOKEN });
  assert.strictEqual(res.ok, true);
  assert.deepStrictEqual(slept, [2000]);
  assert.strictEqual(fake.callsTo('chat.postMessage').length, 2);
  assert.strictEqual(fake.posted.length, 1);
});

test('a Retry-After over 60 s fails at once, and retries 0 fails at the first 429', async (t) => {
  const { fake, api, slept } = await setup(t);
  fake.rateLimitOnce('chat.postMessage', 61);
  await assert.rejects(api.call('chat.postMessage', { channel: 'C1' }, { token: TOKEN }), (err) => err.status === 429);
  fake.rateLimitOnce('conversations.history', 1);
  await assert.rejects(
    api.call('conversations.history', { channel: 'C1' }, { token: TOKEN, retries: 0 }),
    (err) => err.status === 429,
  );
  assert.deepStrictEqual(slept, []);
});

test('a write is never retried once its connection broke after the request went out; a read is retried once', async (t) => {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits++;
    if (req.url.endsWith('chat.postMessage')) {
      req.socket.destroy(); // the answer is lost; the message may have been posted
      return;
    }
    res.writeHead(500);
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const slept = [];
  const api = createSlackApi({
    apiBase: `http://127.0.0.1:${server.address().port}/api`,
    sleep: async (ms) => slept.push(ms),
    log: () => {},
  });
  await assert.rejects(api.call('chat.postMessage', { channel: 'C1' }, { token: TOKEN }));
  assert.strictEqual(hits, 1);
  await assert.rejects(api.call('users.info', { user: 'U1' }, { token: TOKEN }), (err) => err.status === 500);
  assert.strictEqual(hits, 3);
  assert.deepStrictEqual(slept, [1000]);
});

test('chat.postMessage whose connection could not be made is sent again, once delivered', async (t) => {
  const { fake } = await setup(t);
  let calls = 0;
  const logs = [];
  const slept = [];
  const api = createSlackApi({
    apiBase: fake.url + '/api',
    sleep: async (ms) => slept.push(ms),
    log: (...a) => logs.push(a.join(' ')),
    fetch: async (...args) => {
      if (++calls === 1) {
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' }) });
      }
      return globalThis.fetch(...args);
    },
  });
  const res = await api.call('chat.postMessage', { channel: 'C1', markdown_text: 'hi' }, { token: TOKEN });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(fake.callsTo('chat.postMessage').length, 1);
  assert.deepStrictEqual(slept, [300]);
  assert.deepStrictEqual(logs, ['slack: chat.postMessage failed (fetch failed (EAI_AGAIN)), retrying in 300 ms']);
});

test('chat.postMessage that gets a 5xx twice is sent a third time after 300 ms and 1 s', async (t) => {
  const { fake, api, slept } = await setup(t);
  let n = 0;
  fake.respond('chat.postMessage', () => (++n <= 2 ? { status: 503, body: { ok: false } } : { status: 200, body: { ok: true, ts: '1.2' } }));
  const res = await api.call('chat.postMessage', { channel: 'C1', markdown_text: 'hi' }, { token: TOKEN });
  assert.strictEqual(res.ts, '1.2');
  assert.strictEqual(n, 3);
  assert.deepStrictEqual(slept, [300, 1000]);
});

test('chat.postMessage gives up after 3 attempts with the error it had before; a 4xx is not retried', async (t) => {
  const { fake, api, slept, logs } = await setup(t);
  let n = 0;
  fake.respond('chat.postMessage', () => (++n, { status: 500, body: { ok: false } }));
  await assert.rejects(api.call('chat.postMessage', { channel: 'C1' }, { token: TOKEN }), (err) => err.status === 500);
  assert.strictEqual(n, 3);
  assert.deepStrictEqual(slept, [300, 1000]);
  assert.ok(logs.includes('slack: chat.postMessage gave up after 3 attempts'));

  n = 0;
  slept.length = 0;
  fake.respond('chat.postMessage', () => (++n, { status: 400, body: { ok: false, error: 'invalid_arguments' } }));
  await assert.rejects(api.call('chat.postMessage', { channel: 'C1' }, { token: TOKEN }), (err) => err.status === 400);
  assert.strictEqual(n, 1);
  assert.deepStrictEqual(slept, []);
});

test('reactions.add and oauth.v2.access are not retried after a 5xx or a refused connection', async (t) => {
  const { fake, api, slept } = await setup(t);
  let n = 0;
  fake.respond('reactions.add', () => (++n, { status: 503, body: { ok: false } }));
  await assert.rejects(api.call('reactions.add', { channel: 'C1', timestamp: '1.2', name: 'eyes' }, { token: TOKEN }), (err) => err.status === 503);
  fake.respond('oauth.v2.access', () => (++n, { status: 502, body: { ok: false } }));
  await assert.rejects(api.call('oauth.v2.access', { code: 'c' }, { form: true }), (err) => err.status === 502);
  assert.strictEqual(n, 2);
  assert.deepStrictEqual(slept, []);

  let calls = 0;
  const refused = createSlackApi({
    sleep: async (ms) => slept.push(ms),
    log: () => {},
    fetch: async () => {
      calls++;
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }) });
    },
  });
  await assert.rejects(refused.call('reactions.add', { channel: 'C1' }, { token: TOKEN }));
  await assert.rejects(refused.call('oauth.v2.access', { code: 'c' }, { form: true }));
  assert.strictEqual(calls, 2);
  assert.deepStrictEqual(slept, []);
});

test('chat.postMessage is not tried again once the relay is stopping', async (t) => {
  const { fake } = await setup(t);
  let n = 0;
  fake.respond('chat.postMessage', () => (++n, { status: 503, body: { ok: false } }));
  const logs = [];
  const ac = new AbortController();
  const api = createSlackApi({
    apiBase: fake.url + '/api',
    sleep: () => new Promise(() => {}), // a pause that only the stop ends
    log: (...a) => logs.push(a.join(' ')),
  });
  const p = api.call('chat.postMessage', { channel: 'C1' }, { token: TOKEN, signal: ac.signal });
  while (!logs.length) await new Promise((r) => setTimeout(r, 5));
  ac.abort();
  await assert.rejects(p, (err) => err.status === 503);
  assert.strictEqual(n, 1);
  assert.strictEqual(logs.at(-1), 'slack: chat.postMessage gave up after 1 attempts: stopping');
  await assert.rejects(api.call('chat.postMessage', { channel: 'C1' }, { token: TOKEN, signal: ac.signal }), (err) => err.status === 503);
  assert.strictEqual(n, 2, 'no retry after stop');
});
