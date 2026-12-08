'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { splitMessage, sanitizeName } = require('../lib/shared/text');

test('short text is one chunk', () => assert.deepEqual(splitMessage('hi'), ['hi']));

test('splits on line boundaries under the limit', () => {
  const t = Array.from({ length: 300 }, (_, i) => 'line ' + i + ' ' + 'x'.repeat(30)).join('\n');
  const parts = splitMessage(t, 4096);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((p) => p.length <= 4096));
  assert.equal(parts.join('\n'), t);
});

test('a single line longer than the limit is hard-split, nothing lost', () => {
  const t = 'y'.repeat(9000);
  const parts = splitMessage(t, 4096);
  assert.deepEqual(parts.map((p) => p.length), [4096, 4096, 808]);
  assert.equal(parts.join(''), t);
});

test('empty text becomes one placeholder chunk', () => assert.deepEqual(splitMessage('  '), ['(empty reply)']));

test('sanitizeName strips control chars and newlines, trims, caps length', () => {
  assert.equal(sanitizeName('  Max\n\u0000Feng  '), 'Max Feng');
  assert.equal(sanitizeName('a'.repeat(100)).length, 64);
  assert.equal(sanitizeName(''), 'someone');
});

test('a trailing newline after a full chunk does not leave an empty chunk', () => {
  assert.deepEqual(splitMessage('a'.repeat(4096) + '\n').map((p) => p.length), [4096]);
});

test('chunks that are only newlines are dropped', () => {
  const parts = splitMessage('a'.repeat(4000) + '\n'.repeat(200));
  assert.ok(parts.length >= 1);
  assert.ok(parts.every((p) => p.trim() !== ''));
  assert.ok(parts.every((p) => p.length <= 4096));
});

test('a hard split of an exact multiple of the limit leaves no empty chunk', () => {
  assert.deepEqual(splitMessage('y'.repeat(8192) + '\n').map((p) => p.length), [4096, 4096]);
});

test('isMessageId accepts a Slack ts only for slack, and only the ts form there', () => {
  const { isMessageId } = require('../lib/shared/text');
  assert.equal(isMessageId('1355517523.000005', 'slack'), true);
  assert.equal(isMessageId('1355517523.123456789', 'slack'), true);
  for (const platform of [undefined, 'telegram', 'discord']) {
    assert.equal(isMessageId('1355517523.000005', platform), false, String(platform));
    assert.equal(isMessageId('1.5', platform), false, String(platform));
    assert.equal(isMessageId('1300000000000000001', platform), true, String(platform));
    assert.equal(isMessageId(42, platform), true, String(platform));
  }
  for (const bad of ['1355517523', 42, '1355517523.', '.000005', '1.2.3', '1355517523.0000000001', ' 1.2', '-1.2', '1e5', '1,5']) {
    assert.equal(isMessageId(bad, 'slack'), false, String(bad));
  }
});
