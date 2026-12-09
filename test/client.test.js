'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { createClient } = require('../lib/cli/client');

// Tiny in-process relay: records each request, answers from `routes`.
async function startServer(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const entry = {
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        body: raw ? JSON.parse(raw) : undefined,
      };
      requests.push(entry);
      handler(entry, req, res);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const relay = 'http://127.0.0.1:' + server.address().port;
  return {
    relay,
    requests,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(r);
      }),
  };
}

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

test('each method hits the right path and verb with the bearer secret', async () => {
  const srv = await startServer((e, req, res) => {
    if (e.method === 'POST' && e.url === '/v1/sessions') return json(res, 200, { id: 'abc', secret: 'sek' });
    if (e.url.endsWith('/links') && e.method === 'POST') return json(res, 200, { url: 'u', code: 'c', expiresInSec: 900 });
    if (e.url.startsWith('/v1/sessions/abc/poll')) return json(res, 200, { events: [], cursor: 3 });
    if (e.url.endsWith('/send')) return json(res, 200, { ok: true, messageIds: [7] });
    if (e.url.endsWith('/chats')) return json(res, 200, { chats: [] });
    return json(res, 200, { ok: true });
  });
  try {
    const c = createClient({ relay: srv.relay });
    assert.deepStrictEqual(await c.createSession({ owner: 'Ann', title: 't' }), { id: 'abc', secret: 'sek' });
    c.setIdentity({ id: 'abc', secret: 'sek' });
    assert.deepStrictEqual(await c.updateSession({ title: 'x' }), { ok: true });
    assert.deepStrictEqual(await c.createLink({ platform: 'telegram', kind: 'group' }), { url: 'u', code: 'c', expiresInSec: 900 });
    assert.deepStrictEqual(await c.revokeLinks({ kind: 'dm' }), { ok: true });
    assert.deepStrictEqual(await c.revokeLinks(), { ok: true });
    assert.deepStrictEqual(await c.poll(0), { events: [], cursor: 3 });
    assert.deepStrictEqual(
      await c.send({ platform: 'telegram', chatId: 5, replyTo: 9, text: 'hi' }),
      { ok: true, messageIds: [7] },
    );
    assert.deepStrictEqual(await c.chats(), { chats: [] });
    assert.deepStrictEqual(await c.unbind('telegram', 5), { ok: true });

    const seen = srv.requests.map((r) => [r.method, r.url, r.auth, r.body]);
    assert.deepStrictEqual(seen, [
      ['POST', '/v1/sessions', undefined, { owner: 'Ann', title: 't' }],
      ['PATCH', '/v1/sessions/abc', 'Bearer sek', { title: 'x' }],
      ['POST', '/v1/sessions/abc/links', 'Bearer sek', { platform: 'telegram', kind: 'group' }],
      ['DELETE', '/v1/sessions/abc/links', 'Bearer sek', { kind: 'dm' }],
      ['DELETE', '/v1/sessions/abc/links', 'Bearer sek', {}],
      ['GET', '/v1/sessions/abc/poll?cursor=0', 'Bearer sek', undefined],
      ['POST', '/v1/sessions/abc/send', 'Bearer sek', { platform: 'telegram', chatId: 5, replyTo: 9, text: 'hi' }],
      ['GET', '/v1/sessions/abc/chats', 'Bearer sek', undefined],
      ['DELETE', '/v1/sessions/abc/chats/telegram/5', 'Bearer sek', undefined],
    ]);
  } finally {
    await srv.close();
  }
});

test('a non-2xx response throws with status and server error message', async () => {
  const srv = await startServer((e, req, res) => {
    if (e.url.endsWith('/send')) return json(res, 403, { error: 'chat not bound' });
    res.writeHead(502, { 'content-type': 'text/plain' });
    res.end('bad gateway');
  });
  try {
    const c = createClient({ relay: srv.relay, id: 'abc', secret: 'sek' });
    await assert.rejects(c.send({ platform: 'telegram', chatId: 1, text: 'x' }), (err) => {
      assert.ok(err instanceof Error);
      assert.strictEqual(err.status, 403);
      assert.match(err.message, /chat not bound/);
      return true;
    });
    await assert.rejects(c.chats(), (err) => {
      assert.strictEqual(err.status, 502);
      return true;
    });
  } finally {
    await srv.close();
  }
});

test('poll passes the cursor and honours abort', async () => {
  const srv = await startServer((e, req, res) => {
    if (e.url.startsWith('/v1/sessions/abc/poll?cursor=42')) return json(res, 200, { events: [{ type: 'x' }], cursor: 43 });
    // Hold any other poll open until the client goes away.
  });
  try {
    const c = createClient({ relay: srv.relay, id: 'abc', secret: 'sek' });
    assert.deepStrictEqual(await c.poll(42), { events: [{ type: 'x' }], cursor: 43 });
    const ac = new AbortController();
    const pending = c.poll(7, ac.signal);
    await new Promise((r) => setTimeout(r, 50));
    ac.abort();
    await assert.rejects(pending, (err) => err.name === 'AbortError');
    assert.strictEqual(srv.requests[1].url, '/v1/sessions/abc/poll?cursor=7');
    const idle = c.poll(42, undefined, { idle: 615 });
    assert.deepStrictEqual(await idle, { events: [{ type: 'x' }], cursor: 43 });
    assert.strictEqual(srv.requests[2].url, '/v1/sessions/abc/poll?cursor=42&idle=615');
    await c.poll(42, undefined, { idle: 0, overheard: true });
    assert.strictEqual(srv.requests[3].url, '/v1/sessions/abc/poll?cursor=42&idle=0&overheard=1');
  } finally {
    await srv.close();
  }
});

test('unbind url-encodes the chat id', async () => {
  const srv = await startServer((e, req, res) => json(res, 200, { ok: true }));
  try {
    const c = createClient({ relay: srv.relay, id: 'abc', secret: 'sek' });
    await c.unbind('telegram', '-100/12 3');
    assert.strictEqual(srv.requests[0].url, '/v1/sessions/abc/chats/telegram/-100%2F12%203');
  } finally {
    await srv.close();
  }
});

test('client.platforms falls back to telegram on 404', async (t) => {
  const old = await startServer((e, req, res) => json(res, 404, { error: 'not_found' }));
  t.after(old.close);
  assert.deepStrictEqual(await createClient({ relay: old.relay }).platforms(), ['telegram']);
  assert.strictEqual(old.requests[0].method, 'GET');
  assert.strictEqual(old.requests[0].url, '/v1/platforms');
  assert.strictEqual(old.requests[0].auth, undefined);

  const now = await startServer((e, req, res) => json(res, 200, { platforms: ['telegram', 'discord'] }));
  t.after(now.close);
  assert.deepStrictEqual(await createClient({ relay: now.relay }).platforms(), ['telegram', 'discord']);

  const broken = await startServer((e, req, res) => json(res, 500, { error: 'internal' }));
  t.after(broken.close);
  await assert.rejects(createClient({ relay: broken.relay }).platforms(), { status: 500 });
});

test('claim posts the code to the session claims route', async () => {
  const srv = await startServer((e, req, res) => json(res, 200, { ok: true, chat: { platform: 'telegram' } }));
  try {
    const c = createClient({ relay: srv.relay, id: 'abc', secret: 'sek' });
    assert.deepStrictEqual(await c.claim({ code: 'ABCDEFGH' }), { ok: true, chat: { platform: 'telegram' } });
    assert.deepStrictEqual(srv.requests, [
      { method: 'POST', url: '/v1/sessions/abc/claims', auth: 'Bearer sek', body: { code: 'ABCDEFGH' } },
    ]);
  } finally {
    await srv.close();
  }
});
