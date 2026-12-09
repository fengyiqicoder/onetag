'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createFakeDiscordRest } = require('./fake-discord');
const { createDiscordRest, routeKey } = require('../lib/relay/discord-rest');

const TOKEN = 'bot-token-SECRET-abc123';
const UA = 'DiscordBot (https://github.com/fengyiqicoder/onetag, 0.1)';

// A client wired to a fresh fake. The clock only moves when the client
// sleeps, so nothing waits in real time.
async function setup(t, options = {}) {
  const fake = await createFakeDiscordRest();
  t.after(() => fake.close());
  const clock = { t: 1_000_000 };
  const sleeps = [];
  const logs = [];
  const rest = createDiscordRest({
    token: TOKEN,
    apiBase: fake.url,
    now: () => clock.t,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock.t += ms;
    },
    log: (...args) => logs.push(args.map(String).join(' ')),
    ...options,
  });
  return { fake, rest, clock, sleeps, logs };
}

test('sends the bot authorization header and JSON body', async (t) => {
  const { fake, rest } = await setup(t);
  const out = await rest.request('POST', '/channels/123/messages', { body: { content: 'hi' } });
  assert.strictEqual(out.id, '1300000000000000100');
  const [call] = fake.calls;
  assert.strictEqual(call.method, 'POST');
  assert.strictEqual(call.path, '/channels/123/messages');
  assert.strictEqual(call.headers.authorization, `Bot ${TOKEN}`);
  assert.strictEqual(call.headers['user-agent'], UA);
  assert.match(call.headers['content-type'], /^application\/json/);
  assert.deepStrictEqual(call.body, { content: 'hi' });
});

test('204 resolves null', async (t) => {
  const { fake, rest } = await setup(t);
  const out = await rest.request('PUT', '/channels/123/messages/456/reactions/%F0%9F%91%80/@me');
  assert.strictEqual(out, null);
  assert.deepStrictEqual(fake.reactions, [{ channelId: '123', messageId: '456', emoji: '👀' }]);
});

test('query parameters are sent', async (t) => {
  const { fake, rest } = await setup(t);
  fake.history['123'] = [{ id: '3' }, { id: '2' }, { id: '1' }];
  const out = await rest.request('GET', '/channels/123/messages', { query: { limit: 2 } });
  assert.deepStrictEqual(out, [{ id: '3' }, { id: '2' }]);
  assert.deepStrictEqual(fake.calls[0].query, { limit: '2' });
});

test('route keys keep the top-level id and mask the rest', () => {
  assert.strictEqual(routeKey('POST', '/channels/123/messages'), 'POST /channels/123/messages');
  assert.strictEqual(
    routeKey('PUT', '/channels/123/messages/456/reactions/%F0%9F%91%80/@me'),
    'PUT /channels/123/messages/:id/reactions/:id/@me',
  );
  assert.strictEqual(routeKey('GET', '/channels/123/messages?limit=5'), 'GET /channels/123/messages');
  assert.strictEqual(routeKey('POST', '/users/@me/channels'), 'POST /users/@me/channels');
  assert.strictEqual(routeKey('GET', '/guilds/9/members/77'), 'GET /guilds/9/members/:id');
  // A webhook token never ends up in a route key (route keys appear in logs).
  assert.strictEqual(routeKey('DELETE', '/webhooks/55/tok-en_SECRET'), 'DELETE /webhooks/55/:id');
});

test('a 429 waits retry_after then succeeds', async (t) => {
  const { fake, rest, sleeps } = await setup(t);
  fake.rateLimitOnce('POST /channels/:id/messages', { retryAfter: 1.5 });
  const out = await rest.request('POST', '/channels/123/messages', { body: { content: 'hi' } });
  assert.strictEqual(out.id, '1300000000000000100');
  assert.deepStrictEqual(sleeps, [1500]);
  assert.strictEqual(fake.calls.length, 2);
});

test('a 429 without a JSON body falls back to the Retry-After header', async (t) => {
  const { fake, rest, sleeps } = await setup(t);
  let first = true;
  fake.respond('GET /users/@me', () => {
    if (!first) return { body: { id: '1' } };
    first = false;
    return { status: 429, headers: { 'retry-after': '3', 'content-type': 'text/html' }, body: undefined };
  });
  await rest.request('GET', '/users/@me');
  assert.deepStrictEqual(sleeps, [3000]);
});

// Yield to the event loop until `cond` holds; fails instead of hanging.
async function until(cond, what) {
  for (let i = 0; i < 2000; i++) {
    if (cond()) return;
    await new Promise((r) => setImmediate(r));
  }
  assert.fail(`timed out waiting for ${what}`);
}

test('a global 429 pauses requests to other routes too', { timeout: 5000 }, async (t) => {
  const fake = await createFakeDiscordRest();
  t.after(() => fake.close());
  const sleeps = [];
  const release = [];
  const rest = createDiscordRest({
    token: TOKEN,
    apiBase: fake.url,
    now: () => 5_000_000, // frozen: only sleeping ends a pause
    sleep: (ms) =>
      new Promise((resolve) => {
        sleeps.push(ms);
        release.push(resolve);
      }),
    log: () => {},
  });
  fake.rateLimitOnce('POST /channels/:id/messages', { retryAfter: 2, global: true });
  const a = rest.request('POST', '/channels/1/messages', { body: { content: 'a' } });
  await until(() => sleeps.length >= 1, 'the first pause');
  assert.deepStrictEqual(sleeps, [2000]);

  const b = rest.request('GET', '/users/@me');
  await until(() => sleeps.length >= 2, 'the second pause');
  assert.deepStrictEqual(sleeps, [2000, 2000]);
  assert.strictEqual(fake.callsTo('GET /users/@me').length, 0, 'the other route waited');

  for (const r of release) r();
  await Promise.all([a, b]);
  assert.strictEqual(fake.callsTo('GET /users/@me').length, 1);
  assert.strictEqual(fake.callsTo('POST /channels/:id/messages').length, 2);
});

test('remaining 0 with reset-after 2 delays the next call on that bucket only', async (t) => {
  const { fake, rest, sleeps } = await setup(t);
  fake.respond('POST /channels/:id/messages', (c) => ({
    headers: {
      'x-ratelimit-bucket': 'abcd1234',
      'x-ratelimit-limit': '5',
      'x-ratelimit-remaining': c.path === '/channels/1/messages' ? '0' : '4',
      'x-ratelimit-reset-after': '2',
    },
    body: { id: '1' },
  }));
  await rest.request('POST', '/channels/1/messages', { body: { content: 'a' } });
  assert.deepStrictEqual(sleeps, []);

  // Same bucket hash, other channel: a different top-level resource.
  await rest.request('POST', '/channels/2/messages', { body: { content: 'b' } });
  // Another route altogether.
  await rest.request('GET', '/users/@me');
  assert.deepStrictEqual(sleeps, [], 'other buckets do not wait');

  await rest.request('POST', '/channels/1/messages', { body: { content: 'c' } });
  assert.deepStrictEqual(sleeps, [2000]);
});

test('one bucket hash shared by two routes is one bucket', async (t) => {
  const { fake, rest, sleeps } = await setup(t);
  const headers = (remaining) => ({
    'x-ratelimit-bucket': 'shared',
    'x-ratelimit-limit': '5',
    'x-ratelimit-remaining': remaining,
    'x-ratelimit-reset-after': '2',
  });
  fake.respond('POST /channels/:id/messages', () => ({ headers: headers('3'), body: { id: '1' } }));
  fake.respond('PUT /channels/:id/messages/:id/reactions/:id/@me', () => ({ status: 204, headers: headers('0') }));
  await rest.request('POST', '/channels/1/messages', { body: {} });
  await rest.request('PUT', '/channels/1/messages/9/reactions/%F0%9F%91%80/@me');
  assert.deepStrictEqual(sleeps, []);
  await rest.request('POST', '/channels/1/messages', { body: {} });
  assert.deepStrictEqual(sleeps, [2000], 'the message waited for the bucket the reaction used up');
});

test('gives up after 3 retries with status 429', async (t) => {
  const { fake, rest, sleeps } = await setup(t);
  fake.respond('POST /channels/:id/messages', () => ({
    status: 429,
    body: { message: 'You are being rate limited.', retry_after: 0.25, global: false },
  }));
  await assert.rejects(rest.request('POST', '/channels/1/messages', { body: { content: 'x' } }), (err) => {
    assert.strictEqual(err.name, 'DiscordError');
    assert.strictEqual(err.status, 429);
    assert.strictEqual(err.retryAfter, 0.25);
    return true;
  });
  assert.strictEqual(fake.calls.length, 4, 'one try and three retries');
  assert.deepStrictEqual(sleeps, [250, 250, 250]);

  // The last 429's pause is kept: the next request waits it out first.
  fake.respond('POST /channels/:id/messages', null);
  await rest.request('POST', '/channels/1/messages', { body: { content: 'y' } });
  assert.deepStrictEqual(sleeps, [250, 250, 250, 250]);
  assert.strictEqual(fake.calls.length, 5);
});

test('a final global 429 pauses the next request on any route', async (t) => {
  const { fake, rest, sleeps } = await setup(t, { maxRetries: 0 });
  fake.rateLimitOnce('POST /channels/:id/messages', { retryAfter: 0.5, global: true });
  await assert.rejects(rest.request('POST', '/channels/1/messages', { body: {} }), (err) => err.status === 429);
  await rest.request('GET', '/users/@me');
  assert.deepStrictEqual(sleeps, [500]);
});

test('a 429 longer than the wait cap fails at once and so do later requests on it', async (t) => {
  const { fake, rest, sleeps } = await setup(t);
  fake.rateLimitOnce('POST /channels/:id/messages', { retryAfter: 120 });
  const is429 = (secs) => (err) => {
    assert.strictEqual(err.name, 'DiscordError');
    assert.strictEqual(err.status, 429);
    assert.ok(Math.abs(err.retryAfter - secs) < 0.01, `retryAfter ${err.retryAfter}`);
    return true;
  };
  await assert.rejects(rest.request('POST', '/channels/1/messages', { body: {} }), is429(120));
  await assert.rejects(rest.request('POST', '/channels/1/messages', { body: {} }), is429(120));
  assert.strictEqual(fake.calls.length, 1, 'the second request never reached Discord');
  assert.deepStrictEqual(sleeps, []);
  // Another channel is a different bucket and goes through.
  await rest.request('POST', '/channels/2/messages', { body: {} });
});

test('a long global 429 fails every route at once', async (t) => {
  const { fake, rest, sleeps } = await setup(t);
  fake.rateLimitOnce('GET /users/@me', { retryAfter: 61, global: true });
  await assert.rejects(rest.request('GET', '/users/@me'), (err) => err.status === 429 && err.retryAfter === 61);
  await assert.rejects(rest.request('GET', '/channels/5'), (err) => err.status === 429);
  assert.strictEqual(fake.calls.length, 1);
  assert.deepStrictEqual(sleeps, []);
});

test('an exhausted bucket resetting past the cap fails at once; the cap is injectable', async (t) => {
  const { fake, rest, sleeps } = await setup(t, { maxWaitMs: 5000 });
  fake.respond('GET /channels/:id', () => ({
    headers: { 'x-ratelimit-bucket': 'b', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset-after': '6' },
    body: { id: '7' },
  }));
  await rest.request('GET', '/channels/7');
  await assert.rejects(rest.request('GET', '/channels/7'), (err) => err.status === 429 && err.retryAfter === 6);
  assert.strictEqual(fake.calls.length, 1);
  assert.deepStrictEqual(sleeps, []);
});

test('a 50007 error surfaces as code 50007', async (t) => {
  const { fake, rest } = await setup(t);
  fake.respond('POST /channels/:id/messages', () => ({
    status: 403,
    body: { message: 'Cannot send messages to this user', code: 50007 },
  }));
  await assert.rejects(rest.request('POST', '/channels/1/messages', { body: { content: 'x' } }), (err) => {
    assert.strictEqual(err.name, 'DiscordError');
    assert.strictEqual(err.status, 403);
    assert.strictEqual(err.code, 50007);
    return true;
  });
  assert.strictEqual(fake.calls.length, 1, '4xx is not retried');
});

test('a 5xx is retried once after 1 s, then thrown', async (t) => {
  const { fake, rest, sleeps } = await setup(t);
  fake.respond('GET /channels/:id', () => ({ status: 502, body: { message: 'Bad Gateway', code: 0 } }));
  await assert.rejects(rest.request('GET', '/channels/9'), (err) => err.status === 502);
  assert.strictEqual(fake.calls.length, 2);
  assert.deepStrictEqual(sleeps, [1000]);

  let n = 0;
  fake.respond('GET /channels/:id', () => (++n === 1 ? { status: 500, body: { message: 'x' } } : { body: { id: '9' } }));
  assert.deepStrictEqual(await rest.request('GET', '/channels/9'), { id: '9' });
});

function failingFetch() {
  const f = async () => {
    f.calls++;
    throw new TypeError('fetch failed');
  };
  f.calls = 0;
  return f;
}

test('a network error on GET, PUT or DELETE is retried once after 1 s, then thrown as status 0', async () => {
  for (const method of ['GET', 'PUT', 'DELETE']) {
    const sleeps = [];
    const fetch = failingFetch();
    const rest = createDiscordRest({ token: TOKEN, fetch, sleep: async (ms) => sleeps.push(ms), log: () => {} });
    await assert.rejects(rest.request(method, '/channels/1'), (err) => {
      assert.strictEqual(err.name, 'DiscordError');
      assert.strictEqual(err.status, 0);
      assert.ok(err.cause instanceof TypeError);
      assert.match(err.message, /fetch failed/);
      return true;
    });
    assert.strictEqual(fetch.calls, 2, method);
    assert.deepStrictEqual(sleeps, [1000], method);
  }
});

test('a network error on POST or PATCH is not retried (a lost response would post twice)', async () => {
  for (const method of ['POST', 'PATCH']) {
    const sleeps = [];
    const fetch = failingFetch();
    const rest = createDiscordRest({ token: TOKEN, fetch, sleep: async (ms) => sleeps.push(ms), log: () => {} });
    await assert.rejects(rest.request(method, '/channels/1/messages', { body: {} }), (err) => err.status === 0);
    assert.strictEqual(fetch.calls, 1, method);
    assert.deepStrictEqual(sleeps, [], method);
  }
});

test('a 5xx on POST is still retried once', async (t) => {
  const { fake, rest, sleeps } = await setup(t);
  let n = 0;
  fake.respond('POST /channels/:id/messages', () => (++n === 1 ? { status: 503, body: { message: 'x' } } : { body: { id: '1' } }));
  assert.deepStrictEqual(await rest.request('POST', '/channels/1/messages', { body: {} }), { id: '1' });
  assert.deepStrictEqual(sleeps, [1000]);
});

function refusedFetch(failures, ok) {
  const f = async (...args) => {
    f.calls++;
    if (f.calls <= failures) {
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
    }
    return ok(...args);
  };
  f.calls = 0;
  return f;
}

const SEND = { body: {}, retrySend: true };

test('a message send whose connection could not be made is sent again, once delivered', async () => {
  const sleeps = [];
  const logs = [];
  const fetch = refusedFetch(1, () => Response.json({ id: '7' }));
  const rest = createDiscordRest({ token: TOKEN, fetch, sleep: async (ms) => sleeps.push(ms), log: (...a) => logs.push(a.join(' ')) });
  assert.deepStrictEqual(await rest.request('POST', '/channels/1/messages', SEND), { id: '7' });
  assert.strictEqual(fetch.calls, 2);
  assert.deepStrictEqual(sleeps, [300]);
  assert.deepStrictEqual(logs, ['discord: POST /channels/1/messages failed (fetch failed (ECONNREFUSED)), retrying in 300 ms']);
});

test('a message send that gets a 5xx twice is sent a third time after 300 ms and 1 s', async (t) => {
  const { fake, rest, sleeps } = await setup(t);
  let n = 0;
  fake.respond('POST /channels/:id/messages', () => (++n <= 2 ? { status: 502, body: { message: 'x' } } : { body: { id: '1' } }));
  assert.deepStrictEqual(await rest.request('POST', '/channels/1/messages', SEND), { id: '1' });
  assert.strictEqual(fake.calls.length, 3);
  assert.deepStrictEqual(sleeps, [300, 1000]);
});

test('a message send gives up after 3 attempts with the error it had before', async (t) => {
  const { fake, rest, sleeps, logs } = await setup(t);
  fake.respond('POST /channels/:id/messages', () => ({ status: 500, body: { message: 'Internal', code: 0 } }));
  await assert.rejects(rest.request('POST', '/channels/1/messages', SEND), (err) => {
    assert.strictEqual(err.name, 'DiscordError');
    assert.strictEqual(err.status, 500);
    assert.strictEqual(err.message, 'discord POST /channels/1/messages failed: 500 (0) Internal');
    return true;
  });
  assert.strictEqual(fake.calls.length, 3);
  assert.deepStrictEqual(sleeps, [300, 1000]);
  assert.strictEqual(logs.at(-1), 'discord: POST /channels/1/messages gave up after 3 attempts');

  const fetch = refusedFetch(5, () => Response.json({ id: '7' }));
  const quiet = createDiscordRest({ token: TOKEN, fetch, sleep: async () => {}, log: () => {} });
  await assert.rejects(quiet.request('POST', '/channels/1/messages', SEND), (err) => {
    assert.strictEqual(err.name, 'DiscordError');
    assert.strictEqual(err.status, 0);
    assert.strictEqual(err.message, 'discord POST /channels/1/messages failed: fetch failed');
    assert.ok(err.cause instanceof TypeError);
    return true;
  });
  assert.strictEqual(fetch.calls, 3);
});

test('a 4xx on a message send is not retried', async (t) => {
  const { fake, rest, sleeps } = await setup(t);
  fake.respond('POST /channels/:id/messages', () => ({ status: 403, body: { message: 'Missing Access', code: 50001 } }));
  await assert.rejects(rest.request('POST', '/channels/1/messages', SEND), (err) => err.status === 403);
  assert.strictEqual(fake.calls.length, 1);
  assert.deepStrictEqual(sleeps, []);
});

test('other POSTs and PATCHes, and a quick send, keep their old behaviour', async (t) => {
  for (const [method, path, opts] of [
    ['POST', '/users/@me/channels', { body: {} }],
    ['PATCH', '/channels/1/messages/2', { body: {} }],
    ['POST', '/channels/1/messages', { body: {} }],
    ['POST', '/channels/1/messages', { ...SEND, quick: true }],
  ]) {
    const sleeps = [];
    const fetch = refusedFetch(5, () => Response.json({}));
    const rest = createDiscordRest({ token: TOKEN, fetch, sleep: async (ms) => sleeps.push(ms), log: () => {} });
    await assert.rejects(rest.request(method, path, opts), (err) => err.status === 0);
    assert.strictEqual(fetch.calls, 1, `${method} ${path} refused`);
    assert.deepStrictEqual(sleeps, [], `${method} ${path} refused`);
  }
  const { fake, rest, sleeps } = await setup(t);
  fake.respond('POST /users/@me/channels', () => ({ status: 503, body: { message: 'x' } }));
  await assert.rejects(rest.request('POST', '/users/@me/channels', { body: {} }), (err) => err.status === 503);
  assert.strictEqual(fake.calls.length, 2, 'a 5xx on another POST: one retry after 1 s, as before');
  assert.deepStrictEqual(sleeps, [1000]);
  fake.respond('POST /channels/:id/messages', () => ({ status: 503, body: { message: 'x' } }));
  await assert.rejects(rest.request('POST', '/channels/1/messages', { ...SEND, quick: true }), (err) => err.status === 503);
  assert.strictEqual(fake.calls.length, 3, 'a quick send is never retried');
});

test('a message send is not tried again once the relay is stopping', async () => {
  const ac = new AbortController();
  const logs = [];
  const fetch = refusedFetch(5, () => Response.json({ id: '7' }));
  const rest = createDiscordRest({
    token: TOKEN,
    fetch,
    sleep: () => new Promise(() => {}), // a pause that only the stop ends
    log: (...a) => logs.push(a.join(' ')),
  });
  const p = rest.request('POST', '/channels/1/messages', { ...SEND, signal: ac.signal });
  await new Promise((r) => setImmediate(r));
  ac.abort();
  await assert.rejects(p, (err) => err.status === 0);
  assert.strictEqual(fetch.calls, 1);
  assert.strictEqual(logs.at(-1), 'discord: POST /channels/1/messages gave up after 1 attempts: stopping');
  await assert.rejects(rest.request('POST', '/channels/1/messages', { ...SEND, signal: ac.signal }));
  assert.strictEqual(fetch.calls, 2, 'no retry after stop');
});

test('a missing or empty credential throws before anything is sent', async () => {
  let calls = 0;
  const fetch = async () => {
    calls++;
    return new Response(null, { status: 204 });
  };
  const withToken = createDiscordRest({ token: TOKEN, fetch, log: () => {} });
  await assert.rejects(withToken.request('GET', '/users/@me', { auth: { bearer: '' } }), /credential/);
  await assert.rejects(withToken.request('GET', '/users/@me', { auth: {} }), /credential/);
  const noToken = createDiscordRest({ token: '', fetch, log: () => {} });
  await assert.rejects(noToken.request('GET', '/users/@me'), /credential/);
  const undefinedToken = createDiscordRest({ fetch, log: () => {} });
  await assert.rejects(undefinedToken.request('GET', '/users/@me'), /credential/);
  assert.strictEqual(calls, 0);
  // auth 'none' needs no token.
  assert.strictEqual(await noToken.request('DELETE', '/webhooks/1/abc', { auth: 'none' }), null);
  assert.strictEqual(calls, 1);
});

test('bucket memory stays bounded', async () => {
  const clock = { t: 1_000_000 };
  const sleeps = [];
  let remaining = '4';
  const rest = createDiscordRest({
    token: TOKEN,
    now: () => clock.t,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock.t += ms;
    },
    fetch: async (url) =>
      new Response('{}', {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'x-ratelimit-bucket': `h${url.split('/').pop()}`,
          'x-ratelimit-remaining': remaining,
          'x-ratelimit-reset-after': '1',
        },
      }),
    log: () => {},
  });
  for (let i = 1; i <= 2500; i++) {
    await rest.request('GET', `/channels/${i}`);
    clock.t += 2000; // every earlier bucket has reset
  }
  const size = rest.size();
  assert.ok(size.routes <= 1001 && size.buckets <= 1001, JSON.stringify(size));

  // A bucket learned while the maps are full is still kept and obeyed.
  remaining = '0';
  await rest.request('GET', '/channels/9999');
  await rest.request('GET', '/channels/9999');
  assert.deepStrictEqual(sleeps, [1000]);
});

test('a call that hangs is cut off after callTimeoutMs', async () => {
  let calls = 0;
  const rest = createDiscordRest({
    token: TOKEN,
    callTimeoutMs: 20,
    fetch: (url, init) =>
      new Promise((_, reject) => {
        calls++;
        init.signal.addEventListener('abort', () => reject(init.signal.reason));
      }),
    sleep: async () => {},
    log: () => {},
  });
  await assert.rejects(rest.request('GET', '/users/@me'), (err) => err.status === 0 && /timed out/.test(err.message));
  assert.strictEqual(calls, 2);
});

test('bearer auth is sent for user-token calls and the token is never logged', async (t) => {
  const { fake, rest, logs } = await setup(t);
  const bearer = 'user-access-TOKEN-xyz789';
  fake.rateLimitOnce('GET /users/@me', { retryAfter: 0.5 });
  fake.rateLimitOnce('DELETE /webhooks/:id/:token', { retryAfter: 0.5 });
  const me = await rest.request('GET', '/users/@me', { auth: { bearer } });
  assert.strictEqual(me.username, 'ann');
  const meCalls = fake.callsTo('GET /users/@me');
  assert.strictEqual(meCalls.length, 2);
  for (const c of meCalls) assert.strictEqual(c.headers.authorization, `Bearer ${bearer}`);

  const webhookToken = 'webhook-TOKEN-secret';
  assert.strictEqual(await rest.request('DELETE', `/webhooks/55/${webhookToken}`, { auth: 'none' }), null);
  for (const c of fake.callsTo('DELETE /webhooks/:id/:token')) assert.strictEqual(c.headers.authorization, undefined);

  fake.respond('GET /channels/:id', () => ({ status: 401, body: { message: '401: Unauthorized', code: 0 } }));
  await assert.rejects(rest.request('GET', '/channels/1'), (err) => {
    assert.ok(!String(err.message).includes(TOKEN));
    return err.status === 401;
  });

  assert.ok(logs.length >= 2, 'the retries were logged');
  const all = logs.join('\n');
  for (const secret of [TOKEN, bearer, webhookToken]) assert.ok(!all.includes(secret), `log leaks ${secret}`);
});

test('a quick call never retries or waits: a 5xx, a 429 and an exhausted bucket fail at once', async (t) => {
  const { fake, rest, sleeps } = await setup(t);
  fake.respond('GET /channels/:id', () => ({ status: 502, body: { message: 'Bad Gateway', code: 0 } }));
  await assert.rejects(rest.request('GET', '/channels/9', { quick: true }), (err) => err.status === 502);
  assert.strictEqual(fake.calls.length, 1);
  fake.rateLimitOnce('DELETE /webhooks/:id/:token', { retryAfter: 0.5 });
  await assert.rejects(rest.request('DELETE', '/webhooks/1/tok', { auth: 'none', quick: true }), (err) => err.status === 429);
  assert.strictEqual(fake.callsTo('DELETE /webhooks/:id/:token').length, 1);
  // The bucket now waits 0.5 s: a quick call does not sleep it out.
  await assert.rejects(rest.request('DELETE', '/webhooks/1/tok', { auth: 'none', quick: true }), (err) => err.status === 429);
  assert.strictEqual(fake.callsTo('DELETE /webhooks/:id/:token').length, 1);
  assert.deepStrictEqual(sleeps, []);
});

test('a quick call that hangs is cut off after quickTimeoutMs, without a retry', async () => {
  let calls = 0;
  const rest = createDiscordRest({
    token: TOKEN,
    quickTimeoutMs: 20,
    fetch: (url, init) =>
      new Promise((_, reject) => {
        calls++;
        init.signal.addEventListener('abort', () => reject(init.signal.reason));
      }),
    sleep: async () => {},
    log: () => {},
  });
  const started = Date.now();
  await assert.rejects(rest.request('GET', '/channels/1', { quick: true }), (err) => err.status === 0 && /timed out/.test(err.message));
  assert.strictEqual(calls, 1);
  assert.ok(Date.now() - started < 1000);
});
