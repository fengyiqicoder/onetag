'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { TEXT, DISCORD_TEXT, SLACK_TEXT, LANGS, pickLang, textsFor } = require('../lib/relay/texts');

test('pickLang maps locale tags to en, zh-Hans or ja; every Chinese tag is zh-Hans', () => {
  const table = [
    ['zh-hans', 'zh-Hans'],
    ['zh-Hans-CN', 'zh-Hans'],
    ['zh', 'zh-Hans'],
    ['ZH', 'zh-Hans'],
    ['zh-CN', 'zh-Hans'],
    ['zh_CN', 'zh-Hans'],
    ['zh-SG', 'zh-Hans'],
    ['zh-hant', 'zh-Hans'],
    ['zh-Hant-TW', 'zh-Hans'],
    ['zh_Hant_HK', 'zh-Hans'],
    ['zh-TW', 'zh-Hans'],
    ['zh_tw', 'zh-Hans'],
    ['zh-HK', 'zh-Hans'],
    ['zh-MO', 'zh-Hans'],
    ['en', 'en'],
    ['en-US', 'en'],
    ['de', 'en'],
    ['ja', 'ja'],
    ['ja-JP', 'ja'],
    ['JA', 'ja'],
    ['ja_JP', 'ja'],
    ['', 'en'],
    [undefined, 'en'],
    [null, 'en'],
    [42, 'en'],
    [{}, 'en'],
  ];
  for (const [tag, want] of table) assert.strictEqual(pickLang(tag), want, `pickLang(${JSON.stringify(tag)})`);
});

test('every language has exactly the same keys, and functions stay functions', () => {
  for (const lang of ['zh-Hans', 'ja']) {
    for (const set of ['TEXT', 'DISCORD_TEXT', 'SLACK_TEXT']) {
      const en = LANGS.en[set];
      const tr = LANGS[lang][set];
      assert.deepStrictEqual(Object.keys(tr).sort(), Object.keys(en).sort(), `${lang} ${set} keys`);
      for (const key of Object.keys(en)) {
        assert.strictEqual(typeof tr[key], typeof en[key], `${lang} ${set}.${key} type`);
      }
    }
  }
});

test('textsFor: English is the existing exports; unknown languages get English', () => {
  assert.strictEqual(textsFor('en').TEXT.used, TEXT.used);
  assert.strictEqual(textsFor('en').DISCORD_TEXT.threads, DISCORD_TEXT.threads);
  assert.strictEqual(textsFor('en').SLACK_TEXT.shared, SLACK_TEXT.shared);
  assert.strictEqual(textsFor('de'), textsFor('en'));
  assert.strictEqual(textsFor(undefined), textsFor('en'));
  assert.strictEqual(textsFor('__proto__'), textsFor('en'));
  assert.strictEqual(textsFor('zh-Hans').TEXT.used, '这个链接已经用过了。');
  assert.strictEqual(textsFor('ja').TEXT.used, 'このリンクはすでに使用されています。');
  assert.strictEqual(textsFor('zh-Hant'), textsFor('en'), 'Traditional Chinese texts are gone');
});

test('the English texts are unchanged', () => {
  const s = { owner: 'Ann', title: 'bug' };
  assert.strictEqual(TEXT.offline(s), "Ann's session is offline right now.");
  assert.strictEqual(TEXT.disconnected, 'This chat was disconnected from its session.');
  assert.strictEqual(
    SLACK_TEXT.notConnected('ABCD-EFGH'),
    "I'm not connected to a session here yet.\n\nTo connect this channel to your AI session, tell the session to run:\n\nnpx -y onetagai connect ABCD-EFGH\n\nThe code works once, for 15 minutes. Mention me for a new one.",
  );
});

test('translations keep commands, codes and bot names verbatim', () => {
  const s = { owner: 'Ann', title: 'bug' };
  for (const lang of ['zh-Hans', 'ja']) {
    const { TEXT: T, DISCORD_TEXT: D, SLACK_TEXT: S } = textsFor(lang);
    const help = T.help('OneTagBot');
    for (const piece of ['/connect@OneTagBot', 'npx -y onetagai connect <code>', '/disconnect@OneTagBot', '/disconnect', 'npx -y onetagai stop', '@OneTagBot']) {
      assert.ok(help.includes(piece), `${lang} help has ${piece}`);
    }
    assert.ok(T.joined('ABCD-EFGH', 'OneTagBot').includes('npx -y onetagai connect ABCD-EFGH'));
    assert.ok(T.notConnected('ABCD-EFGH', 'OneTagBot').includes('/connect@OneTagBot'));
    assert.ok(T.alreadyConnected(s).includes('npx -y onetagai unlink'));
    assert.ok(T.announce(s, 'OneTagBot').includes('@OneTagBot'));
    assert.ok(S.disconnected('ABCD-EFGH').startsWith(T.disconnected));
    assert.ok(S.joined('ABCD-EFGH').includes('npx -y onetagai connect ABCD-EFGH'));
    assert.ok(D.notConnected.includes('"npx -y onetagai connect"'));
  }
});
