'use strict';

const EMPTY_PLACEHOLDER = '(empty reply)';
const DEFAULT_NAME = 'someone';

// Cut a line that is longer than the limit into pieces of at most `limit`
// UTF-16 units, never splitting a surrogate pair.
function hardSplit(line, limit) {
  const pieces = [];
  let rest = line;
  while (rest.length > limit) {
    let cut = limit;
    const code = rest.charCodeAt(cut - 1);
    if (cut > 1 && code >= 0xd800 && code <= 0xdbff) cut -= 1;
    pieces.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  pieces.push(rest);
  return pieces;
}

// Split text into chunks of at most `limit` characters, breaking on line
// boundaries where possible. The newline at each line-boundary break is
// dropped, so joining line-split chunks with '\n' restores the text.
function splitMessage(text, limit = 4096) {
  const s = String(text ?? '');
  if (s.trim() === '') return [EMPTY_PLACEHOLDER];
  if (s.length <= limit) return [s];

  const chunks = [];
  let current = null;
  for (const line of s.split('\n')) {
    if (line.length > limit) {
      if (current !== null) chunks.push(current);
      const pieces = hardSplit(line, limit);
      current = pieces.pop();
      chunks.push(...pieces);
    } else if (current === null) {
      current = line;
    } else if (current.length + 1 + line.length <= limit) {
      current += '\n' + line;
    } else {
      chunks.push(current);
      current = line;
    }
  }
  if (current !== null) chunks.push(current);
  // Telegram rejects blank messages, so drop chunks that are only whitespace.
  const nonBlank = chunks.filter((c) => c.trim() !== '');
  return nonBlank.length ? nonBlank : [EMPTY_PLACEHOLDER];
}

// Make a display name safe to show: control characters and newlines become
// spaces, runs of whitespace collapse, ends are trimmed, length is capped.
function sanitizeName(s, max = 64) {
  const cleaned = String(s ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const capped = Array.from(cleaned).slice(0, max).join('').trim();
  return capped || DEFAULT_NAME;
}

// A chat message id: a safe integer (Telegram) or a decimal string of up to
// 20 digits (Discord snowflakes exceed Number.MAX_SAFE_INTEGER); on Slack
// (`platform` 'slack') only a ts string ("1355517523.000005"). Strings are
// never converted to numbers.
function isMessageId(v, platform) {
  if (platform === 'slack') return typeof v === 'string' && /^\d{1,20}\.\d{1,9}$/.test(v);
  return Number.isSafeInteger(v) || (typeof v === 'string' && /^\d{1,20}$/.test(v));
}

module.exports = { splitMessage, sanitizeName, isMessageId };
