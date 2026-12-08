'use strict';

// Discord Gateway v10 client over an injected WHATWG WebSocket class.
// It keeps one connection alive: heartbeats, Identify or Resume after Hello,
// reconnects with backoff, and stops for good on close codes Discord marks as
// not reconnectable. The token is only ever put in Identify and Resume
// payloads, never in logs.

const INTENTS = 37377; // GUILDS | GUILD_MESSAGES | DIRECT_MESSAGES | MESSAGE_CONTENT
const QUERY = '/?v=10&encoding=json';
const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 30000;
const SENDS_PER_SECOND = 2;
const IDENTIFY_FLOOR = 10; // never Identify with this many or fewer left
const ZOMBIE_CLOSE = 4000;
const BUDGET_RECHECK_MS = 60000; // when Discord gives no reset_after

// Close codes with Reconnect = false.
const FATAL = {
  4004: 'Authentication failed',
  4010: 'Invalid shard',
  4011: 'Sharding required',
  4012: 'Invalid API version',
  4013: 'Invalid intent(s)',
  4014: 'Disallowed intent(s)',
};

const OP = {
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  RESUME: 6,
  RECONNECT: 7,
  INVALID_SESSION: 9,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
};

function createGateway({
  token,
  intents = INTENTS,
  rest,
  WebSocketImpl = globalThis.WebSocket,
  onDispatch = () => {},
  log = (...args) => console.error(...args),
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  random = Math.random,
  gatewayUrl,
} = {}) {
  let url = null; // from /gateway/bot, or gatewayUrl
  let sessionId = null;
  let resumeUrl = null;
  let seq = null;
  let identifyRemaining = Infinity;
  let identifyResetAfter = 0;
  let status = 'connecting';
  let stopped = false;
  let ws = null; // the live socket; events from any other socket are ignored
  let conn = null; // per-connection state: { sock, mode, identified, acked, heartbeat }
  let backoff = BACKOFF_MIN_MS;
  let readyWaiter = null; // { resolve, reject } until the first READY
  let signalStopped;
  const stoppedSignal = new Promise((resolve) => (signalStopped = resolve));
  let startPromise = null; // a second start() gets the same promise
  let quickReconnectUsed = false; // one immediate reconnect per READY/RESUMED
  const timers = new Set();
  const queue = []; // { sock, build } waiting for the send guard
  const sendTimes = []; // when each recent frame went out
  let sendTimer = null;

  // A timer that is forgotten when it fires and cancelled by stop().
  function after(ms, fn) {
    const handle = setTimer(() => {
      timers.delete(handle);
      if (!stopped) fn();
    }, ms);
    timers.add(handle);
    return handle;
  }

  function cancel(handle) {
    if (handle === null || handle === undefined) return;
    timers.delete(handle);
    clearTimer(handle);
  }

  function wait(ms) {
    return new Promise((resolve) => after(ms, resolve));
  }

  // ---- outgoing: at most SENDS_PER_SECOND frames in any 1000 ms ----------

  function enqueue(sock, build) {
    queue.push({ sock, build });
    flushQueue();
  }

  function flushQueue() {
    if (sendTimer !== null || stopped) return;
    while (queue.length) {
      const t = now();
      while (sendTimes.length && t - sendTimes[0] >= 1000) sendTimes.shift();
      if (sendTimes.length >= SENDS_PER_SECOND) {
        sendTimer = after(sendTimes[0] + 1000 - t, () => {
          sendTimer = null;
          flushQueue();
        });
        return;
      }
      const { sock, build } = queue.shift();
      if (sock !== ws) continue; // its connection is gone
      const payload = build();
      if (!payload) continue;
      try {
        sock.send(JSON.stringify(payload));
        sendTimes.push(t);
      } catch (err) {
        log('discord gateway send failed:', err.message);
      }
    }
  }

  // ---- connection lifecycle ------------------------------------------------

  function settleStart(err) {
    if (!readyWaiter) return;
    const w = readyWaiter;
    readyWaiter = null;
    if (err) w.reject(err);
    else w.resolve();
  }

  function dropConnection(code) {
    const c = conn;
    conn = null;
    ws = null;
    if (!c) return;
    cancel(c.heartbeat);
    c.heartbeat = null;
    if (code !== undefined) {
      try {
        c.sock.close(code);
      } catch (err) {
        log('discord gateway close failed:', err.message);
      }
    }
  }

  function scheduleReconnect(delay) {
    status = sessionId && resumeUrl ? 'resuming' : 'connecting';
    after(delay, () => {
      connect().catch(onConnectError);
    });
  }

  function onConnectError(err) {
    if (stopped) return;
    if (err && err.tokenRejected) {
      halt('401 token rejected', err);
      return;
    }
    log('discord gateway connect failed:', err && err.message);
    retry();
  }

  // Discord asked us to reconnect (op 7, op 9 d=true) or the connection is
  // zombied: one immediate reconnect, then the normal backoff until a READY
  // or RESUMED shows the connection works again.
  function reconnectSoon() {
    if (!quickReconnectUsed) {
      quickReconnectUsed = true;
      scheduleReconnect(0);
    } else {
      retry();
    }
  }

  // A failed or closed connection: back off, then resume if we can.
  function retry() {
    const delay = backoff;
    backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
    log(`discord gateway reconnecting in ${delay}ms`);
    scheduleReconnect(delay);
  }

  // Before every Identify: keep clear of the daily Identify budget.
  async function waitForIdentifyBudget() {
    while (!stopped && identifyRemaining <= IDENTIFY_FLOOR) {
      await fetchGatewayInfo();
      if (stopped || identifyRemaining > IDENTIFY_FLOOR) return;
      status = 'connecting';
      const ms = identifyResetAfter > 0 ? identifyResetAfter : BUDGET_RECHECK_MS;
      log(`discord identify budget low (${identifyRemaining} left), waiting ${Math.ceil(ms / 1000)}s`);
      await wait(ms); // the loop re-fetches before going on
    }
  }

  async function connect() {
    if (stopped) return;
    const resuming = !!(sessionId && resumeUrl);
    if (!resuming) await waitForIdentifyBudget();
    if (stopped) return;
    if (!url) {
      // The first /gateway/bot failed: fetch it again before connecting.
      await fetchGatewayInfo();
      if (stopped) return;
      if (!url) throw new Error('discord /gateway/bot returned no url');
    }
    const mode = sessionId && resumeUrl ? 'resume' : 'identify';
    status = mode === 'resume' ? 'resuming' : 'connecting';
    const base = (mode === 'resume' ? resumeUrl : url).replace(/\/+$/, '');
    const sock = new WebSocketImpl(`${base}${QUERY}`);
    ws = sock;
    conn = { sock, mode, identified: false, acked: true, heartbeat: null };
    const c = conn;
    sock.addEventListener('message', (ev) => {
      if (sock === ws) onMessage(c, ev);
    });
    sock.addEventListener('close', (ev) => {
      if (sock === ws) onClose(ev && ev.code, ev && ev.reason);
    });
    sock.addEventListener('error', () => {
      if (sock !== ws) return;
      log('discord gateway socket error');
      dropConnection(ZOMBIE_CLOSE);
      if (!stopped) retry();
    });
  }

  function onClose(code, reason) {
    dropConnection();
    if (stopped) return;
    if (FATAL[code]) {
      halt(`${code} ${FATAL[code]}`);
      return;
    }
    log(`discord gateway closed: ${code}${reason ? ` ${reason}` : ''}`);
    retry();
  }

  // Stop for good: a close code that must not be retried.
  function halt(reason, err) {
    stopped = true;
    signalStopped();
    status = `stopped: ${reason}`;
    log(`discord gateway stopped: ${reason}`);
    clearAll();
    dropConnection(1000);
    settleStart(err || new Error(`discord gateway stopped: ${reason}`));
  }

  function clearAll() {
    for (const h of [...timers]) cancel(h);
    sendTimer = null;
    queue.length = 0;
  }

  // ---- incoming ------------------------------------------------------------

  function heartbeatPayload() {
    return { op: OP.HEARTBEAT, d: seq };
  }

  function beat(c, interval) {
    c.heartbeat = null;
    if (c !== conn) return;
    if (!c.acked) {
      log('discord gateway heartbeat not acknowledged, reconnecting');
      dropConnection(ZOMBIE_CLOSE);
      reconnectSoon();
      return;
    }
    c.acked = false;
    enqueue(c.sock, heartbeatPayload);
    c.heartbeat = after(interval, () => beat(c, interval));
  }

  function onHello(c, d) {
    const interval = Number(d && d.heartbeat_interval);
    cancel(c.heartbeat);
    c.acked = true;
    if (interval > 0) c.heartbeat = after(interval * random(), () => beat(c, interval));
    if (c.identified) return; // one Identify or Resume per connection
    c.identified = true;
    if (c.mode === 'resume') {
      enqueue(c.sock, () => ({ op: OP.RESUME, d: { token, session_id: sessionId, seq } }));
    } else {
      enqueue(c.sock, () => {
        identifyRemaining -= 1;
        return {
          op: OP.IDENTIFY,
          d: { token, intents, properties: { os: 'linux', browser: 'onetag', device: 'onetag' } },
        };
      });
    }
  }

  function onMessage(c, ev) {
    let msg;
    try {
      if (typeof ev.data !== 'string') throw new Error('not a text frame');
      msg = JSON.parse(ev.data);
      if (!msg || typeof msg !== 'object') throw new Error('not an object');
    } catch (err) {
      log('discord gateway bad frame, reconnecting:', err.message);
      dropConnection(ZOMBIE_CLOSE);
      retry();
      return;
    }
    switch (msg.op) {
      case OP.DISPATCH:
        if (Number.isInteger(msg.s)) seq = msg.s;
        if (msg.t === 'READY') {
          sessionId = msg.d && msg.d.session_id;
          resumeUrl = msg.d && msg.d.resume_gateway_url;
          status = 'ready';
          backoff = BACKOFF_MIN_MS;
          quickReconnectUsed = false;
        } else if (msg.t === 'RESUMED') {
          status = 'ready';
          backoff = BACKOFF_MIN_MS;
          quickReconnectUsed = false;
        }
        dispatch(msg.t, msg.d);
        if (msg.t === 'READY') settleStart();
        break;
      case OP.HEARTBEAT:
        enqueue(c.sock, heartbeatPayload);
        break;
      case OP.HEARTBEAT_ACK:
        c.acked = true;
        break;
      case OP.HELLO:
        onHello(c, msg.d);
        break;
      case OP.RECONNECT:
        log('discord gateway op 7 reconnect requested');
        dropConnection(ZOMBIE_CLOSE);
        reconnectSoon();
        break;
      case OP.INVALID_SESSION:
        log(`discord gateway op 9 invalid session (resumable: ${msg.d === true})`);
        dropConnection(ZOMBIE_CLOSE);
        if (msg.d === true && sessionId && resumeUrl) {
          reconnectSoon();
        } else {
          sessionId = null;
          resumeUrl = null;
          seq = null;
          scheduleReconnect(1000 + random() * 4000);
        }
        break;
      default:
        break;
    }
  }

  // A handler error, thrown or as a rejected promise, is logged and never
  // reaches the process.
  function dispatch(t, d) {
    try {
      const out = onDispatch(t, d);
      if (out && typeof out.then === 'function') {
        out.then(undefined, (err) => log(`discord dispatch ${t} failed:`, err && err.message));
      }
    } catch (err) {
      log(`discord dispatch ${t} failed:`, err && err.message);
    }
  }

  // ---- public --------------------------------------------------------------

  async function fetchGatewayInfo() {
    let info;
    try {
      info = await rest.request('GET', '/gateway/bot');
    } catch (err) {
      if (err && err.status === 401) throw Object.assign(new Error('discord token rejected'), { tokenRejected: true });
      throw err;
    }
    if (!url) url = gatewayUrl || (info && info.url);
    const limit = info && info.session_start_limit;
    if (limit && Number.isFinite(limit.remaining)) {
      identifyRemaining = limit.remaining;
      identifyResetAfter = Math.max(0, Number(limit.reset_after) || 0);
    }
    return info;
  }

  // A second call while the first is running returns the same promise.
  function start() {
    if (!startPromise) startPromise = run();
    return startPromise;
  }

  async function run() {
    if (stopped) throw new Error(`discord gateway ${status}`);
    if (typeof WebSocketImpl !== 'function') {
      throw new Error(
        'Discord needs a WebSocket: start node with --experimental-websocket (Node 20) or use Node 22 or later',
      );
    }
    status = 'connecting';
    const started = new Promise((resolve, reject) => {
      readyWaiter = { resolve, reject };
    });
    started.catch(() => {}); // settled before we return it when stop() races us
    try {
      const fetched = fetchGatewayInfo();
      fetched.catch(() => {}); // a late failure after stop() is not interesting
      await Promise.race([fetched, stoppedSignal]);
    } catch (err) {
      if (stopped) throw new Error('discord gateway stopped');
      if (err && err.tokenRejected) {
        halt('401 token rejected', err);
        readyWaiter = null;
        throw err;
      }
      // Anything else (network, 5xx): retry with the normal backoff; start
      // settles on READY or on a fatal stop.
      onConnectError(err);
      return started;
    }
    if (stopped) throw new Error('discord gateway stopped');
    if (!url) {
      onConnectError(new Error('discord /gateway/bot returned no url'));
      return started;
    }
    connect().catch(onConnectError);
    return started;
  }

  async function stop() {
    if (stopped) return;
    stopped = true;
    signalStopped();
    status = 'stopped: stop requested';
    clearAll();
    dropConnection(1000); // 1000 ends the session on Discord's side
    settleStart(new Error('discord gateway stopped'));
  }

  function state() {
    return status;
  }

  return { start, stop, state };
}

module.exports = { createGateway, INTENTS, FATAL_CLOSE_CODES: FATAL };
