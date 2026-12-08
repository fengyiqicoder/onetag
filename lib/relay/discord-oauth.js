'use strict';

const { sanitizeName } = require('../shared/text');
const { TEXT } = require('./texts');

const API_BASE = 'https://discord.com/api/v10';
// One page load answers within about 20 s: token exchange 8 s, then the
// webhook delete and the channel lookup are quick calls (3 s each, no
// retries), then at most 2 s for the first announcement.
const EXCHANGE_TIMEOUT_MS = 8000;
const ANNOUNCE_WAIT_MS = 2000;
// Every exchange is a real call to Discord from the shared relay's address,
// and too many refused calls get that address banned for every platform
// user. So: at most 3 exchanges per link code, 5 per minute per client
// address, 120 per minute in all, and a 429 from Discord pauses them all.
const ATTEMPTS_PER_LINK = 3;
const EXCHANGES_PER_IP_MINUTE = 5;
const EXCHANGES_PER_MINUTE = 120;
const TRACKED_IPS_MAX = 10000;
const MINUTE = 60 * 1000;
const LINK_TTL_MS = 15 * 60 * 1000; // a group link's life; attempt counts are kept as long
const ATTEMPTS_MAX = 10000; // link codes with counted attempts
const STATE = /^(group|dm)\.([0-9a-f]{32})$/;
const SNOWFLAKE = /^\d{1,20}$/;
const WEBHOOK_TOKEN = /^[A-Za-z0-9_-]{1,256}$/;
const CODE_MAX = 512;
const USER_AGENT = 'DiscordBot (https://github.com/fengyiqicoder/onetag, 0.1)';

const DID_NOT_FINISH = 'Discord did not finish the authorization. Open the link again.';
// No bot name or link code here: the page never echoes the request.
const TOO_MANY = 'Too many requests, try again in a minute. Or ask your session for the line to send in the channel.';
const USED_UP = 'This link is used up. Ask the owner for a new one.';
const WRONG_SERVER = 'The channel Discord reported is not in the server you picked. Open the link again.';
const LINK_TEXT = {
  used: [410, TEXT.used],
  expired: [410, TEXT.expired],
};
const answer = (status, text) => ({ status, text });
const linkAnswer = (error) => answer(...(LINK_TEXT[error] || [400, TEXT.invalid]));
// A display name, or '' when there is none (sanitizeName('') is "someone").
const nameOf = (s) => (typeof s === 'string' && s.trim() !== '' ? sanitizeName(s) : '');

// The callback of the one-click channel link (GET /discord/oauth). Discord
// adds the bot, the owner picks a channel, and Discord comes back here with
// `code` and `state=group.<link code>`. The relay exchanges the code, reads
// the channel id off the incoming webhook Discord created, deletes that
// webhook at once and binds the channel. The access and refresh tokens are
// never used or kept. Nothing secret (the OAuth code, tokens, the webhook
// token, the client secret, the link code) is ever logged.
//
// handle(searchParams) -> Promise<{status, text}>, a plain-text page.
function createDiscordOAuth({
  applicationId,
  clientSecret,
  redirectUri,
  apiBase = API_BASE,
  fetch = globalThis.fetch,
  rest,
  discord,
  store,
  log = (...args) => console.error(...args),
  now = Date.now,
  callTimeoutMs = EXCHANGE_TIMEOUT_MS,
  announceWaitMs = ANNOUNCE_WAIT_MS,
}) {
  const basic = 'Basic ' + Buffer.from(`${applicationId}:${clientSecret}`).toString('base64');
  const attempts = new Map(); // link code -> { count, until }, oldest first
  let exchanges = []; // times of the exchanges in the last minute
  const byIp = new Map(); // client address -> times of its exchanges in the last minute
  let pausedUntil = 0; // after a 429 from Discord
  const pending = new Set(); // background webhook deletes (tests wait on them)

  function pruneAttempts() {
    const t = now();
    for (const [code, a] of attempts) if (a.until <= t) attempts.delete(code);
    while (attempts.size >= ATTEMPTS_MAX) attempts.delete(attempts.keys().next().value);
  }

  const attemptsOf = (code) => {
    const a = attempts.get(code);
    return a && a.until > now() ? a.count : 0;
  };

  function countAttempt(code) {
    const count = attemptsOf(code) + 1;
    attempts.delete(code);
    if (attempts.size >= ATTEMPTS_MAX / 2) pruneAttempts();
    attempts.set(code, { count, until: now() + LINK_TTL_MS });
    return count;
  }

  // Room for one more exchange right now, for this client address and for
  // the relay? Counts it in both if so; a refusal counts in neither.
  function allowExchange(ip) {
    const t = now();
    if (t < pausedUntil) return false;
    const cutoff = t - MINUTE;
    const key = String(ip || '');
    if (!byIp.has(key) && byIp.size >= TRACKED_IPS_MAX) {
      for (const [k, times] of byIp) if (!times.some((x) => x > cutoff)) byIp.delete(k);
      if (byIp.size >= TRACKED_IPS_MAX) return false;
    }
    const mine = (byIp.get(key) || []).filter((x) => x > cutoff);
    if (mine.length >= EXCHANGES_PER_IP_MINUTE) {
      byIp.set(key, mine);
      return false;
    }
    exchanges = exchanges.filter((x) => x > cutoff);
    if (exchanges.length >= EXCHANGES_PER_MINUTE) return false;
    exchanges.push(t);
    mine.push(t);
    byIp.set(key, mine);
    return true;
  }

  // POST /oauth2/token, once (never retried). Returns {token}, {rateLimited}
  // or {failed}. Only the HTTP status is logged.
  async function exchange(code) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error('timed out')), callTimeoutMs);
    try {
      const res = await fetch(`${apiBase}/oauth2/token`, {
        method: 'POST',
        headers: {
          authorization: basic,
          'content-type': 'application/x-www-form-urlencoded',
          'user-agent': USER_AGENT,
        },
        body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri }).toString(),
        signal: ac.signal,
      });
      const text = await res.text();
      if (res.status === 429) {
        let after = Number(res.headers.get('retry-after'));
        try {
          const body = JSON.parse(text);
          if (typeof body.retry_after === 'number') after = body.retry_after;
        } catch {
          // keep the header's value
        }
        const sec = Number.isFinite(after) && after > 0 ? after : 0;
        pausedUntil = Math.max(pausedUntil, now() + Math.max(sec * 1000, MINUTE));
        log(`discord oauth: token exchange rate limited (${sec} s); exchanges paused`);
        return { rateLimited: true };
      }
      if (res.status < 200 || res.status >= 300) {
        log(`discord oauth: token exchange refused (${res.status})`);
        return { failed: true };
      }
      try {
        return { token: JSON.parse(text) };
      } catch {
        log('discord oauth: token exchange answered something other than JSON');
        return { failed: true };
      }
    } catch {
      log(`discord oauth: token exchange failed (${ac.signal.aborted ? 'timeout' : 'network'})`);
      return { failed: true };
    } finally {
      clearTimeout(timer);
    }
  }

  const failure = (err) => (err && err.status != null ? `${err.status}${err.code != null ? ` ${err.code}` : ''}` : 'error');

  // The webhook is only a way to learn the channel: delete it at once, with
  // one quick call. A failure is logged (status and Discord's code only) and
  // does not stop the bind; it returns the webhook to try again later.
  async function deleteWebhook(webhook) {
    if (!SNOWFLAKE.test(String(webhook.id)) || typeof webhook.token !== 'string' || !WEBHOOK_TOKEN.test(webhook.token)) {
      log('discord oauth: could not delete the install webhook (unexpected id or token)');
      return null;
    }
    try {
      await rest.request('DELETE', `/webhooks/${webhook.id}/${webhook.token}`, { auth: 'none', quick: true });
      return null;
    } catch (err) {
      log(`discord oauth: could not delete the install webhook ${webhook.id} (${failure(err)})`);
      return { id: String(webhook.id), token: webhook.token };
    }
  }

  // Second try, after the page was answered: a normal call (it may wait out
  // a rate limit and retry a 5xx once).
  function retryDelete(webhook) {
    const p = rest
      .request('DELETE', `/webhooks/${webhook.id}/${webhook.token}`, { auth: 'none' })
      .then(
        () => log(`discord oauth: deleted the install webhook ${webhook.id} on the second try`),
        (err) => log(`discord oauth: could not delete the install webhook ${webhook.id} on the second try (${failure(err)})`),
      )
      .finally(() => pending.delete(p));
    pending.add(p);
  }

  // The first announcement's result if it arrives within announceWaitMs,
  // else null (it goes on in the background; the connector logs a failure).
  function soon(promise) {
    let timer;
    const wait = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), announceWaitMs);
      if (timer.unref) timer.unref();
    });
    return Promise.race([promise, wait]).finally(() => clearTimeout(timer));
  }

  const botName = () => (typeof discord.botName === 'function' && discord.botName()) || 'OneTagAi';

  // `leftover.webhook`: a webhook whose quick delete failed.
  async function group(oauthCode, linkCode, redirectGuild, leftover) {
    const result = await exchange(oauthCode);
    if (result.rateLimited) return answer(429, TOO_MANY);
    let token = result.token;
    const webhook = token && token.webhook && typeof token.webhook === 'object' ? token.webhook : null;
    const tokenGuild = token && token.guild && typeof token.guild === 'object' ? token.guild : {};
    const guildName = nameOf(tokenGuild.name);
    token = null; // the access and refresh tokens are never used
    if (!webhook || !SNOWFLAKE.test(String(webhook.channel_id))) {
      if (webhook) leftover.webhook = await deleteWebhook(webhook);
      if (result.token) log('discord oauth: the answer had no usable webhook');
      return answer(502, DID_NOT_FINISH);
    }
    const channelId = String(webhook.channel_id);
    const guildId = webhook.guild_id != null ? String(webhook.guild_id) : tokenGuild.id != null ? String(tokenGuild.id) : null;
    leftover.webhook = await deleteWebhook(webhook);
    if (redirectGuild && guildId && redirectGuild !== guildId) return answer(400, WRONG_SERVER);

    const res = await discord.bindChannel({ code: linkCode, guildId, channelId });
    if (res.error === 'bound_elsewhere') return answer(409, TEXT.boundElsewhere);
    if (res.error === 'wrong_server') return answer(400, WRONG_SERVER);
    if (res.error === 'no_access') {
      return answer(
        403,
        "OneTag can't see the channel you picked. Give it permission to view the channel and send messages there, then open the link again.",
      );
    }
    if (res.error === 'not_text') {
      return answer(400, 'OneTag can only connect a text channel. Open the link again and pick a text channel.');
    }
    if (res.error === 'failed') {
      return answer(502, "OneTag couldn't reach Discord to finish connecting. Open the link again.");
    }
    if (res.error) return linkAnswer(res.error);

    log(`discord channel ${channelId} connected by link`);
    const channel = nameOf(res.channelName) || channelId;
    const server = nameOf(res.guildName) || guildName;
    const where = `#${channel}${server ? ` on ${server}` : ''}`;
    const announced = await soon(res.announced || Promise.resolve({ ok: true }));
    if (announced === null) {
      return answer(200, `Connected to ${where}. OneTag's first message there is on its way. You can close this page.`);
    }
    if (announced.canPost === false) {
      return answer(
        200,
        `Connected, but OneTag can't post in #${channel}. Give it permission to view the channel and send messages there.`,
      );
    }
    if (!announced.ok) {
      return answer(
        200,
        `Connected, but OneTag's first message in #${channel} did not go through. Mention @${botName()} there to check that it can post.`,
      );
    }
    return answer(200, `Connected. OneTag posted in ${where}. You can close this page.`);
  }

  // `ip`: the client's address, as the relay's other per-address limits see it.
  async function handle(params, { ip = '' } = {}) {
    const oauthCode = params.get('code');
    const state = params.get('state');
    if (params.has('error') || !oauthCode || !state || oauthCode.length > CODE_MAX) return answer(400, DID_NOT_FINISH);
    const m = STATE.exec(state);
    if (!m) return answer(400, TEXT.invalid);
    const [, kind, linkCode] = m;
    if (kind === 'dm') {
      return answer(
        400,
        `One-click direct-message links aren't supported. To message the session, send @${botName()} a direct message with the connect line its owner gave you.`,
      );
    }
    // Check the link before spending Discord's code; it is used only in
    // bindChannel, after Discord confirmed the install.
    const peeked = store.peekLink(linkCode, 'group');
    if (attemptsOf(linkCode) >= ATTEMPTS_PER_LINK && (!peeked.error || peeked.error === 'unknown')) {
      return answer(410, USED_UP);
    }
    const session = peeked.error ? null : store.getSession(peeked.sessionId);
    if (!session || session.blocked) return linkAnswer(peeked.error);
    if (!allowExchange(ip)) return answer(429, TOO_MANY);
    const count = countAttempt(linkCode);
    const redirectGuild = SNOWFLAKE.test(params.get('guild_id') || '') ? params.get('guild_id') : null;
    const leftover = { webhook: null };
    try {
      return await group(oauthCode, linkCode, redirectGuild, leftover);
    } finally {
      // Out of tries and still unused: the link goes.
      if (count >= ATTEMPTS_PER_LINK && !store.peekLink(linkCode, 'group').error) store.deleteLink(linkCode);
      // After the page is answered.
      if (leftover.webhook) setImmediate(() => retryDelete(leftover.webhook));
    }
  }

  // Resolves once the background webhook deletes have finished (tests).
  async function idle() {
    for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
    while (pending.size) await Promise.all([...pending]);
  }

  return { handle, idle };
}

module.exports = { createDiscordOAuth };
