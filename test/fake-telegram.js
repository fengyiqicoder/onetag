'use strict';

const http = require('node:http');

// An in-process stand-in for the Telegram Bot API. It implements only the
// methods the connector uses and records what the bot sent. Resolves once the
// server is listening, so `url` is ready to pass as the connector's apiBase.
function createFakeTelegram({ id = 999, username = 'OneTagBot' } = {}) {
  const fake = {
    sent: [], // sendMessage bodies
    reactions: [], // setMessageReaction bodies
    offsets: [], // offset of every getUpdates call
    failReactions: false,
    failSend: null, // (body) => true makes that sendMessage fail
    members: new Map(), // 'chatId:userId' -> status for getChatMember (default 'member')
    memberCalls: [], // getChatMember bodies
    failMembers: false,
    hang: new Set(), // methods that never get an answer
    hung: [], // methods that were left hanging
    url: null,
  };
  const updates = [];
  let nextUpdateId = 1;
  let nextMessageId = 1000;
  const waiters = new Set();

  function pending(offset) {
    return updates.filter((u) => u.update_id >= offset);
  }

  function reply(res, body) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  const methods = {
    getMe: (body, res) => reply(res, { ok: true, result: { id, is_bot: true, first_name: 'OneTag', username } }),
    sendMessage: (body, res) => {
      if (fake.failSend && fake.failSend(body)) {
        reply(res, { ok: false, error_code: 429, description: 'Too Many Requests: retry after 5' });
        return;
      }
      fake.sent.push(body);
      reply(res, { ok: true, result: { message_id: nextMessageId++, chat: { id: body.chat_id }, text: body.text } });
    },
    setMessageReaction: (body, res) => {
      if (fake.failReactions) {
        reply(res, { ok: false, error_code: 400, description: 'Bad Request: REACTION_INVALID' });
        return;
      }
      fake.reactions.push(body);
      reply(res, { ok: true, result: true });
    },
    getChatMember: (body, res) => {
      fake.memberCalls.push(body);
      if (fake.failMembers) {
        reply(res, { ok: false, error_code: 400, description: 'Bad Request: chat not found' });
        return;
      }
      const status = fake.members.get(`${body.chat_id}:${body.user_id}`) || 'member';
      reply(res, { ok: true, result: { user: { id: body.user_id, is_bot: false, first_name: 'U' }, status } });
    },
    getUpdates: (body, res) => {
      const offset = body.offset || 0;
      fake.offsets.push(offset);
      const ready = pending(offset);
      if (ready.length || !body.timeout) {
        reply(res, { ok: true, result: ready });
        return;
      }
      const waiter = {
        offset,
        done: (list) => {
          waiters.delete(waiter);
          clearTimeout(waiter.timer);
          reply(res, { ok: true, result: list });
        },
      };
      waiter.timer = setTimeout(() => waiter.done([]), body.timeout * 1000);
      waiters.add(waiter);
    },
  };

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const method = req.url.split('/').pop();
      if (fake.hang.has(method)) {
        fake.hung.push(method);
        return; // closed by fake.close()
      }
      const handler = methods[method];
      if (req.method !== 'POST' || !req.url.startsWith('/bot') || !handler) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error_code: 404, description: 'Not Found' }));
        return;
      }
      handler(raw ? JSON.parse(raw) : {}, res);
    });
  });

  // Queue one update, or an array delivered together as one batch. Returns
  // the assigned update_id (or an array of them).
  fake.push = (update) => {
    const batch = (Array.isArray(update) ? update : [update]).map((u) => ({ update_id: nextUpdateId++, ...u }));
    updates.push(...batch);
    for (const w of [...waiters]) {
      const ready = pending(w.offset);
      if (ready.length) w.done(ready);
    }
    const ids = batch.map((u) => u.update_id);
    return Array.isArray(update) ? ids : ids[0];
  };

  fake.close = () =>
    new Promise((resolve) => {
      for (const w of [...waiters]) w.done([]);
      server.close(() => resolve());
      server.closeAllConnections();
    });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      fake.url = `http://127.0.0.1:${server.address().port}`;
      resolve(fake);
    });
  });
}

module.exports = { createFakeTelegram };
