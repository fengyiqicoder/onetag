'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createStore } = require('./store');
const { createHub } = require('./hub');
const { createLimiter } = require('./ratelimit');
const { createTelegram } = require('./telegram');
const { createServer } = require('./server');
const { createClaims } = require('./claims');
const { createDiscordRest } = require('./discord-rest');
const { createGateway: createDiscordGateway } = require('./discord-gateway');
const { createDiscord } = require('./discord');
const { createDiscordOAuth } = require('./discord-oauth');
const { createSlack } = require('./slack');

const TELEGRAM_VARS = ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_BOT_USERNAME'];
const DISCORD_VARS = ['DISCORD_BOT_TOKEN', 'DISCORD_APPLICATION_ID'];
const SLACK_VARS = ['SLACK_CLIENT_ID', 'SLACK_CLIENT_SECRET', 'SLACK_SIGNING_SECRET'];
const PUBLIC_URL = 'https://bot.onetagai.com';
const NO_PLATFORM =
  'no chat platform configured: set TELEGRAM_BOT_TOKEN and TELEGRAM_BOT_USERNAME, or DISCORD_BOT_TOKEN and DISCORD_APPLICATION_ID';
const NO_WEBSOCKET =
  'Discord needs a WebSocket: start node with --experimental-websocket (Node 20) or use Node 22 or later';
function defaultLog(...args) {
  console.log(new Date().toISOString(), ...args);
}

// An env value, with whitespace-only counted as unset.
function value(env, name) {
  const v = env[name];
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : null;
}

// PUBLIC_URL is where Slack sends people and events: an https origin with
// nothing after it (plain http only on this machine, for tests).
function validPublicUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  const local = url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost');
  return (
    (url.protocol === 'https:' || local) &&
    url.pathname === '/' &&
    url.search === '' &&
    url.hash === '' &&
    !url.username &&
    !url.password &&
    !String(raw).includes('?') &&
    !String(raw).includes('#')
  );
}

// DISCORD_REDIRECT_URI: where Discord sends the owner back after the
// one-click link. https (plain http only on this machine, for tests), no
// credentials or fragment.
function validRedirectUri(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  const local = url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost');
  return (url.protocol === 'https:' || local) && !url.username && !url.password && url.hash === '' && !String(raw).includes('#');
}

// Which platforms the env configures. ADMIN_TOKEN and a half-set Telegram
// pair are errors. A Discord problem (half-set pair, no WebSocket class) or
// a half-set Slack trio only disables that platform while another one is
// usable; with no usable platform it is the error.
function readConfig(env, WebSocketImpl) {
  const missing = [];
  const halfMissing = (names) => {
    const set = names.filter((n) => value(env, n));
    return set.length && set.length < names.length ? names.filter((n) => !value(env, n)) : [];
  };
  const telegramMissing = halfMissing(TELEGRAM_VARS);
  missing.push(...telegramMissing);
  if (env.ADMIN_TOKEN === undefined || String(env.ADMIN_TOKEN).trim() === '') missing.push('ADMIN_TOKEN');
  if (missing.length) throw new Error(`missing required environment variable(s): ${missing.join(', ')}`);
  const telegram = TELEGRAM_VARS.every((n) => value(env, n));

  const discordMissing = halfMissing(DISCORD_VARS);
  let discord = DISCORD_VARS.every((n) => value(env, n));
  let discordDisabled = null;
  if (discordMissing.length) {
    discordDisabled = `missing required environment variable(s): ${discordMissing.join(', ')}`;
  } else if (discord && typeof WebSocketImpl !== 'function') {
    discordDisabled = NO_WEBSOCKET;
    discord = false;
  }
  const slackMissing = halfMissing(SLACK_VARS);
  let slack = SLACK_VARS.every((n) => value(env, n));
  let slackDisabled = slackMissing.length
    ? `missing required environment variable(s): ${slackMissing.join(', ')}`
    : null;
  if (slack && !validPublicUrl(value(env, 'PUBLIC_URL') || PUBLIC_URL)) {
    slackDisabled = 'PUBLIC_URL is not a valid https URL';
    slack = false;
  }
  if (!telegram && !discord && !slack) throw new Error(discordDisabled || slackDisabled || NO_PLATFORM);
  return { telegram, discord, discordDisabled, slack, slackDisabled };
}

// Wire store, hub, limiter, the configured connectors and the HTTP API
// together from an env-like object. Resolves once the server listens; the
// Discord gateway then connects in the background. A Discord gateway that
// fails or stops never stops the relay: it shows in /healthz instead, so
// systemd cannot loop on Identify.
async function startRelay(
  env,
  { log = defaultLog, WebSocketImpl = globalThis.WebSocket, createGateway = createDiscordGateway } = {},
) {
  const config = readConfig(env, WebSocketImpl);
  if (config.discordDisabled) log(`onetag relay: discord disabled: ${config.discordDisabled}`);
  if (config.slackDisabled) log(`onetag relay: slack disabled: ${config.slackDisabled}`);

  const port = env.PORT === undefined || env.PORT === '' ? 8787 : Number(env.PORT);
  const host = env.HOST || '127.0.0.1';
  const dataDir = env.DATA_DIR || './data';

  fs.mkdirSync(dataDir, { recursive: true });
  const store = createStore(path.join(dataDir, 'store.json'));
  const hub = createHub({ ringSize: 50, onlineWindowMs: 40000, bootGraceMs: 40000 });
  const limiter = createLimiter({ perSecond: 1, perMinute: 20 });
  // Codes a bot posts in a chat and the API that claims them: one table.
  const claims = createClaims();
  const connectors = {};
  const telegram = config.telegram
    ? createTelegram({
        token: value(env, 'TELEGRAM_BOT_TOKEN'),
        username: value(env, 'TELEGRAM_BOT_USERNAME'),
        ...(env.TELEGRAM_API_BASE ? { apiBase: env.TELEGRAM_API_BASE } : {}),
        store,
        hub,
        limiter,
        claims,
        log,
      })
    : null;
  if (telegram) connectors.telegram = telegram;

  let discord = null;
  let discordOAuth = null; // the one-click link's callback, when configured
  let discordFailure = null; // message of a start() that rejected
  let shuttingDown = false;
  if (config.discord) {
    const rest = createDiscordRest({
      token: value(env, 'DISCORD_BOT_TOKEN'),
      ...(env.DISCORD_API_BASE ? { apiBase: env.DISCORD_API_BASE } : {}),
      log,
    });
    // Built here rather than inside the connector so DISCORD_GATEWAY_URL can
    // reach it. The gateway logs a dispatch that fails.
    const gateway = createGateway({
      token: value(env, 'DISCORD_BOT_TOKEN'),
      rest,
      WebSocketImpl,
      log,
      ...(env.DISCORD_GATEWAY_URL ? { gatewayUrl: env.DISCORD_GATEWAY_URL } : {}),
      onDispatch: (t, d) => discord.handleDispatch(t, d),
    });
    // The one-click channel link needs the application's client secret.
    // Without it (or with an unusable redirect) the typed line is the way in.
    let oauth = null;
    const clientSecret = value(env, 'DISCORD_CLIENT_SECRET');
    if (clientSecret) {
      const redirectUri =
        value(env, 'DISCORD_REDIRECT_URI') || `${(value(env, 'PUBLIC_URL') || PUBLIC_URL).replace(/\/+$/, '')}/discord/oauth`;
      if (validRedirectUri(redirectUri)) oauth = { redirectUri, clientSecret };
      else log('onetag relay: discord one-click links disabled: DISCORD_REDIRECT_URI is not a valid https URL');
    }
    discord = createDiscord({
      token: value(env, 'DISCORD_BOT_TOKEN'),
      applicationId: value(env, 'DISCORD_APPLICATION_ID'),
      store,
      hub,
      limiter,
      rest,
      gateway,
      WebSocketImpl,
      oauth: oauth ? { redirectUri: oauth.redirectUri } : null,
      log,
    });
    if (oauth) {
      discordOAuth = createDiscordOAuth({
        applicationId: value(env, 'DISCORD_APPLICATION_ID'),
        clientSecret: oauth.clientSecret,
        redirectUri: oauth.redirectUri,
        ...(env.DISCORD_API_BASE ? { apiBase: env.DISCORD_API_BASE } : {}),
        rest,
        discord,
        store,
        log,
      });
    }
    // A start that failed without stopping the gateway (for example
    // /gateway/bot unreachable) would otherwise read "connecting" for ever.
    const state = () => {
      const s = String(discord.state());
      return discordFailure && !s.startsWith('stopped') ? `failed: ${discordFailure}` : s;
    };
    connectors.discord = { ...discord, state };
  }

  // Slack has no connection to keep: events arrive at /slack/events.
  const slack = config.slack
    ? createSlack({
        clientId: value(env, 'SLACK_CLIENT_ID'),
        clientSecret: value(env, 'SLACK_CLIENT_SECRET'),
        signingSecret: value(env, 'SLACK_SIGNING_SECRET'),
        publicUrl: value(env, 'PUBLIC_URL') || PUBLIC_URL,
        ...(env.SLACK_API_BASE ? { apiBase: env.SLACK_API_BASE } : {}),
        ...(env.SLACK_AUTHORIZE_URL ? { authorizeUrl: env.SLACK_AUTHORIZE_URL } : {}),
        ...(value(env, 'SLACK_BOT_NAME') ? { botName: value(env, 'SLACK_BOT_NAME') } : {}),
        plainText: /^(1|true|yes)$/i.test(value(env, 'SLACK_PLAIN_TEXT') || ''),
        store,
        hub,
        limiter,
        claims,
        log,
      })
    : null;
  if (slack) connectors.slack = slack;

  const disabled = {};
  if (config.discordDisabled) disabled.discord = config.discordDisabled;
  if (config.slackDisabled) disabled.slack = config.slackDisabled;
  const server = createServer({
    store,
    hub,
    claims,
    connectors,
    disabled,
    discordOAuth,
    adminToken: env.ADMIN_TOKEN,
    log,
  });
  // Longer than the proxy's idle timeout, so the proxy never reuses a
  // connection the relay is closing.
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;

  const stopConnectors = async () => {
    if (telegram) await telegram.stop();
    if (discord) await discord.stop();
    if (slack) await slack.stop();
  };

  if (telegram) await telegram.start();
  if (slack) await slack.start();
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve();
      });
    });
  } catch (err) {
    await stopConnectors();
    throw err;
  }

  let stopping = null;
  function stop() {
    if (!stopping) {
      shuttingDown = true;
      process.off('SIGTERM', onSignal);
      process.off('SIGINT', onSignal);
      // Cut held polls at once rather than waiting for them to time out.
      const closed = new Promise((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      stopping = (async () => {
        hub.stop();
        await stopConnectors();
        await closed;
      })();
    }
    return stopping;
  }
  function onSignal(signal) {
    log(`received ${signal}, shutting down`);
    stop().then(
      () => process.exit(0),
      (err) => {
        log('shutdown failed:', err.message);
        process.exit(1);
      },
    );
  }
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);

  const actualPort = server.address().port;
  log(`relay listening on ${host}:${actualPort}`);

  // After listen: the HTTP API is up at once, and /healthz plus the links'
  // 503 cover a Discord that is not ready yet.
  if (discord) {
    discord.start().catch((err) => {
      if (shuttingDown) return; // stop() settles start; nothing went wrong
      discordFailure = (err && err.message) || String(err);
      log(`onetag relay: discord: ${discordFailure}`);
    });
  }
  return { server, port: actualPort, stop };
}

module.exports = { startRelay };

if (require.main === module) {
  startRelay(process.env).catch((err) => {
    console.error(`onetag relay: ${err.message}`);
    process.exit(1);
  });
}
