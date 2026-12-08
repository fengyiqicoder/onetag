'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createClaims, ALPHABET } = require('../lib/relay/claims');

const CHAT = { id: '-100', kind: 'group', title: 'Team' };

function setup(opts = {}) {
  const clock = { t: 1_000_000 };
  const claims = createClaims({ now: () => clock.t, ...opts });
  return { clock, claims };
}

test('a code is 8 characters from the alphabet without look-alikes', () => {
  const { claims } = setup();
  assert.strictEqual(ALPHABET, 'ABCDEFGHJKMNPQRSTUVWXYZ23456789');
  for (let i = 0; i < 50; i++) {
    const code = claims.issue('telegram', { id: String(-i), kind: 'group', title: 'x' });
    assert.match(code, /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/);
  }
});

test('a second issue within the lifetime returns the same code and refreshes the title', () => {
  const { claims, clock } = setup();
  const code = claims.issue('telegram', CHAT);
  clock.t += 14 * 60 * 1000;
  assert.strictEqual(claims.issue('telegram', { ...CHAT, title: 'Renamed' }), code);
  assert.deepStrictEqual(claims.take(code), { platform: 'telegram', chat: { id: '-100', kind: 'group', title: 'Renamed' } });
});

test('take works once; after a take a new code is issued', () => {
  const { claims } = setup();
  const code = claims.issue('telegram', CHAT);
  assert.deepStrictEqual(claims.take(code), { platform: 'telegram', chat: CHAT });
  assert.deepStrictEqual(claims.take(code), { error: 'unknown' });
  const again = claims.issue('telegram', CHAT);
  assert.notStrictEqual(again, code);
});

test('an expired code is reported once, then unknown; a new issue makes a new code', () => {
  const { claims, clock } = setup();
  const code = claims.issue('telegram', CHAT);
  clock.t += 15 * 60 * 1000;
  assert.deepStrictEqual(claims.take(code), { error: 'expired' });
  assert.deepStrictEqual(claims.take(code), { error: 'unknown' });
  assert.notStrictEqual(claims.issue('telegram', CHAT), code);
});

test('the same chat id on two platforms gets two codes', () => {
  const { claims } = setup();
  assert.notStrictEqual(claims.issue('telegram', CHAT), claims.issue('discord', CHAT));
});

test('drop forgets a chat code', () => {
  const { claims } = setup();
  const code = claims.issue('telegram', CHAT);
  claims.drop('telegram', -100);
  assert.deepStrictEqual(claims.take(code), { error: 'unknown' });
  claims.drop('telegram', 'nothing'); // no throw
});

test('at the cap the oldest live code is dropped; expired ones are pruned first', () => {
  const { claims, clock } = setup({ max: 3 });
  const a = claims.issue('telegram', { id: '1', kind: 'group', title: 'a' });
  clock.t += 1;
  const b = claims.issue('telegram', { id: '2', kind: 'group', title: 'b' });
  clock.t += 1;
  const c = claims.issue('telegram', { id: '3', kind: 'group', title: 'c' });
  clock.t += 1;
  const d = claims.issue('telegram', { id: '4', kind: 'group', title: 'd' });
  assert.deepStrictEqual(claims.take(a), { error: 'unknown' });
  for (const code of [b, c, d]) assert.ok(claims.take(code).chat);
});

test('a code that collides with a live one is drawn again', () => {
  // Draws: first code all A, second draw all A again (collision), then all B.
  const seq = [...Array(8).fill(0), ...Array(8).fill(0), ...Array(8).fill(1)];
  const { claims } = setup({ random: () => seq.shift() });
  assert.strictEqual(claims.issue('telegram', { id: '1', kind: 'group', title: 'a' }), 'AAAAAAAA');
  assert.strictEqual(claims.issue('telegram', { id: '2', kind: 'group', title: 'b' }), 'BBBBBBBB');
});

test('normalize accepts lowercase, dashes and spaces; rejects anything else', () => {
  const { claims } = setup();
  for (const input of ['abcd-efgh', 'abcdefgh', 'ABCD EFGH', ' AbCd-EfGh ']) assert.strictEqual(claims.normalize(input), 'ABCDEFGH');
  for (const input of ['ABCDEFG', 'ABCDEFGHJ', 'ABCDEFGI', 'ABCD0FGH', 'ABCD_EFG', '', null, 42, 'ABCD\nEFGH'])
    assert.strictEqual(claims.normalize(input), null, String(input));
});

test('format shows the code as two groups of four', () => {
  const { claims } = setup();
  assert.strictEqual(claims.format('ABCDEFGH'), 'ABCD-EFGH');
});
