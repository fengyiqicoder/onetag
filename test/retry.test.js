'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { neverSent, errorCode, describe } = require('../lib/shared/retry');

const fetchFailed = (code) => new TypeError('fetch failed', { cause: Object.assign(new Error('socket'), { code }) });

test('describe adds the code behind a fetch error, and nothing else', () => {
  assert.strictEqual(describe(fetchFailed('ECONNRESET')), 'fetch failed (ECONNRESET)');
  assert.strictEqual(describe(fetchFailed('UND_ERR_SOCKET')), 'fetch failed (UND_ERR_SOCKET)');
  assert.strictEqual(describe(new TypeError('fetch failed')), 'fetch failed');
  // A platform's own error string or number is not a code here.
  assert.strictEqual(describe(Object.assign(new Error('slack chat.postMessage failed: not_in_channel'), { code: 'not_in_channel' })), 'slack chat.postMessage failed: not_in_channel');
  assert.strictEqual(describe(Object.assign(new Error('discord failed: 403 (50001)'), { code: 50001 })), 'discord failed: 403 (50001)');
  // A message that already names the code is not repeated.
  assert.strictEqual(describe(Object.assign(new Error('connect ECONNREFUSED 1.2.3.4:443'), { code: 'ECONNREFUSED' })), 'connect ECONNREFUSED 1.2.3.4:443');
  const agg = new TypeError('fetch failed', { cause: Object.assign(new AggregateError([Object.assign(new Error('a'), { code: 'ECONNREFUSED' })]), {}) });
  assert.strictEqual(errorCode(agg), 'ECONNREFUSED');
});

test('neverSent is true only for a connection that could not be made', () => {
  for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']) assert.ok(neverSent(fetchFailed(code)), code);
  for (const code of ['ECONNRESET', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT']) assert.ok(!neverSent(fetchFailed(code)), code);
  assert.ok(!neverSent(new TypeError('fetch failed')));
  const refused = Object.assign(new Error('r'), { code: 'ECONNREFUSED' });
  const reset = Object.assign(new Error('r'), { code: 'ECONNRESET' });
  assert.ok(neverSent(new TypeError('fetch failed', { cause: new AggregateError([refused, refused]) })));
  assert.ok(!neverSent(new TypeError('fetch failed', { cause: new AggregateError([refused, reset]) })));
  // Fails closed: another code anywhere along the chain wins.
  assert.ok(!neverSent(Object.assign(new Error('x'), { code: 'ECONNRESET', cause: refused })));
  assert.ok(!neverSent(Object.assign(new Error('x'), { code: 'ECONNREFUSED', cause: reset })));
  assert.ok(neverSent(Object.assign(new AggregateError([refused, refused]), { code: 'ECONNREFUSED' })));
});
