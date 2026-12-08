'use strict';

const crypto = require('node:crypto');

// No I, L, O, 0 or 1: a code is read off a phone and typed or spoken.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const LENGTH = 8;
const CODE = new RegExp(`^[${ALPHABET}]{${LENGTH}}$`);

const chatKey = (platform, chatId) => JSON.stringify([String(platform), String(chatId)]);

// What a person typed, as a raw code: case, spaces and dashes do not matter.
function normalize(input) {
  if (typeof input !== 'string') return null;
  const code = input.replace(/[ -]/g, '').toUpperCase();
  return CODE.test(code) ? code : null;
}

const format = (code) => `${code.slice(0, 4)}-${code.slice(4)}`;

// Short-lived codes a bot posts in a chat so the chat can be claimed by a
// session ("bot first, code second"). Memory only: a relay restart forgets
// them, and the person sends /connect for a new one. One live code per chat.
function createClaims({ now = Date.now, ttlMs = 15 * 60 * 1000, max = 5000, random = crypto.randomInt } = {}) {
  const byCode = new Map(); // code -> { platform, chat, at }; insertion order is age order
  const byChat = new Map(); // chat key -> code

  function remove(code) {
    const entry = byCode.get(code);
    if (!entry) return;
    byCode.delete(code);
    byChat.delete(chatKey(entry.platform, entry.chat.id));
  }

  const expired = (entry) => now() - entry.at >= ttlMs;

  function prune() {
    for (const [code, entry] of byCode) if (expired(entry)) remove(code);
  }

  function draw() {
    let code;
    do {
      code = '';
      for (let i = 0; i < LENGTH; i++) code += ALPHABET[random(ALPHABET.length)];
    } while (byCode.has(code));
    return code;
  }

  function issue(platform, chat) {
    prune();
    const key = chatKey(platform, chat.id);
    const stored = { id: String(chat.id), kind: chat.kind, title: chat.title };
    const existing = byChat.get(key);
    if (existing) {
      byCode.get(existing).chat = stored;
      return existing;
    }
    while (byCode.size >= max) remove(byCode.keys().next().value);
    const code = draw();
    byCode.set(code, { platform, chat: stored, at: now() });
    byChat.set(key, code);
    return code;
  }

  function take(code) {
    const entry = byCode.get(code);
    if (!entry) return { error: 'unknown' };
    remove(code);
    if (expired(entry)) return { error: 'expired' };
    return { platform: entry.platform, chat: entry.chat };
  }

  function drop(platform, chatId) {
    const code = byChat.get(chatKey(platform, chatId));
    if (code) remove(code);
  }

  return { issue, take, drop, normalize, format };
}

module.exports = { createClaims, normalize, format, ALPHABET };
