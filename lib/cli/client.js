'use strict';

function createClient({ relay, id, secret, fetch = globalThis.fetch }) {
  const base = String(relay).replace(/\/+$/, '');
  let sessionId = id;
  let sessionSecret = secret;

  async function request(method, path, { body, auth = true, signal } = {}) {
    const headers = {};
    if (auth) headers.authorization = 'Bearer ' + sessionSecret;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(base + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) {
      const detail = data && typeof data.error === 'string' ? ': ' + data.error : '';
      const err = new Error(`relay ${method} ${path} failed with ${res.status}${detail}`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function session(suffix = '') {
    return '/v1/sessions/' + encodeURIComponent(sessionId) + suffix;
  }

  return {
    setIdentity({ id: newId, secret: newSecret }) {
      sessionId = newId;
      sessionSecret = newSecret;
    },
    // The chat platforms this relay offers. A relay from before Discord has no
    // such route and offers Telegram only.
    async platforms() {
      try {
        const data = await request('GET', '/v1/platforms', { auth: false });
        const list = data && Array.isArray(data.platforms) ? data.platforms.filter((p) => typeof p === 'string') : [];
        return list;
      } catch (err) {
        if (err.status === 404) return ['telegram'];
        throw err;
      }
    },
    createSession({ owner, title }) {
      return request('POST', '/v1/sessions', { body: { owner, title }, auth: false });
    },
    updateSession({ owner, title } = {}) {
      return request('PATCH', session(), { body: { owner, title } });
    },
    createLink({ platform, kind }) {
      return request('POST', session('/links'), { body: { platform, kind } });
    },
    // Claims the chat whose bot posted `code` (see `connect <code>`).
    claim({ code }) {
      return request('POST', session('/claims'), { body: { code } });
    },
    revokeLinks({ kind } = {}) {
      return request('DELETE', session('/links'), { body: { kind } });
    },
    // `idle`: whole seconds since an agent last waited (0 while one waits).
    // `overheard`: this CLI takes overheard events (messages that did not
    // mention the bot); a relay offers them only to a poll that says so.
    poll(cursor, signal, { idle, overheard = false } = {}) {
      const query =
        '?cursor=' +
        encodeURIComponent(cursor) +
        (idle === undefined ? '' : '&idle=' + encodeURIComponent(idle)) +
        (overheard ? '&overheard=1' : '');
      return request('GET', session('/poll' + query), { signal });
    },
    send({ platform, chatId, replyTo, text }) {
      return request('POST', session('/send'), { body: { platform, chatId, replyTo, text } });
    },
    chats() {
      return request('GET', session('/chats'));
    },
    unbind(platform, chatId) {
      return request(
        'DELETE',
        session('/chats/' + encodeURIComponent(platform) + '/' + encodeURIComponent(chatId)),
      );
    },
  };
}

module.exports = { createClient };
