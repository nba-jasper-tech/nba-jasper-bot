// Long-life / auto-reconnect helpers shared by the single-bot mode
// (index.js) and the multi-tenant pairing server (pairing/server.js).
//
// WhatsApp sockets drop for ordinary reasons all the time (network blips,
// server restarts, phone offline, restartRequired after pairing). The bot
// should reconnect by itself with exponential backoff + jitter, capped so
// it never hammers WhatsApp, and reset the backoff once a connection opens.
//
// It must NOT reconnect when reconnecting cannot help or would fight
// another session:
//   401 loggedOut        — device was unlinked; pairing again is required
//   403 forbidden        — account banned/restricted by WhatsApp
//   440 connectionReplaced — another instance took over this session;
//                            reconnecting would make two sockets fight

export const FATAL_DISCONNECT_CODES = new Set([401, 403, 440]);

export function disconnectCode(lastDisconnect) {
  return lastDisconnect?.error?.output?.statusCode
    ?? lastDisconnect?.error?.statusCode
    ?? null;
}

export function isFatalDisconnect(code) {
  return FATAL_DISCONNECT_CODES.has(code);
}

export function fatalReason(code) {
  if (code === 401) return 'logged out (device unlinked)';
  if (code === 403) return 'forbidden (account banned or restricted by WhatsApp)';
  if (code === 440) return 'connection replaced by another instance';
  return `fatal disconnect (${code})`;
}

/**
 * Exponential backoff with jitter, capped.
 * attempt 0 -> ~base, then doubles each attempt up to max.
 * Returned delay is in [capped/2, capped] so many sessions reconnecting
 * after an outage do not all hit WhatsApp in the same second.
 */
export function backoffDelay(attempt, { baseMs = 2000, maxMs = 60000, random = Math.random } = {}) {
  const exp = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt));
  return Math.round(exp / 2 + random() * (exp / 2));
}

/**
 * One reconnect scheduler per socket/session. Guarantees:
 * - at most one pending reconnect timer (no reconnect storms)
 * - backoff grows per consecutive failure, resets on successful open
 * - stop() cancels everything (graceful shutdown / manual disconnect)
 */
export function createReconnect({
  connect,
  label = 'bot',
  baseMs = 2000,
  maxMs = 60000,
  log = console.log,
  random = Math.random,
  setTimer = (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
  clearTimer = (t) => clearTimeout(t),
} = {}) {
  let attempt = 0;
  let timer = null;
  let stopped = false;
  let connecting = false;

  async function runConnect() {
    if (stopped || connecting) return;
    connecting = true;
    try {
      await connect();
    } catch (e) {
      log(`⚠️ ${label}: reconnect attempt failed (${e?.message || e}).`);
      schedule();
    } finally {
      connecting = false;
    }
  }

  function schedule() {
    if (stopped || timer) return false; // already pending — no storm
    const delay = backoffDelay(attempt, { baseMs, maxMs, random });
    attempt += 1;
    log(`🔌 ${label}: connection closed, reconnecting in ${Math.round(delay / 1000)}s (attempt ${attempt})...`);
    timer = setTimer(() => { timer = null; runConnect(); }, delay);
    return true;
  }

  return {
    schedule,
    /** Call when the connection opens: next drop starts from base delay. */
    reset() { attempt = 0; },
    stop() {
      stopped = true;
      if (timer) { clearTimer(timer); timer = null; }
    },
    /** Undo stop() — used when a logged-out session is re-paired. */
    resume() { stopped = false; },
    get attempt() { return attempt; },
    get pending() { return Boolean(timer); },
    get stopped() { return stopped; },
  };
}

/**
 * Process-level safety nets. A stray rejected promise or thrown error in
 * one command/session must not kill every paired bot. We log it and, for
 * uncaught exceptions (unknown state), ask the caller to restart sockets
 * or exit so pm2/systemd restarts a clean process.
 */
export function installProcessGuards({ label = 'bot', onFatal = null, log = console.error } = {}) {
  if (globalThis.__nbaProcessGuardsInstalled) return false;
  globalThis.__nbaProcessGuardsInstalled = true;
  process.on('unhandledRejection', (reason) => {
    log(`⚠️ ${label}: unhandled rejection (kept running):`, reason?.stack || reason);
  });
  process.on('uncaughtException', (err) => {
    log(`💥 ${label}: uncaught exception:`, err?.stack || err);
    if (onFatal) {
      try { onFatal(err); } catch { /* ignore */ }
    }
  });
  return true;
}

/** Trim a Map/Set-like cache to a maximum size, oldest entries first. */
export function capMap(map, max) {
  while (map.size > max) map.delete(map.keys().next().value);
  return map;
}
