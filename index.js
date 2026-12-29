import 'dotenv/config';
import makeWASocket, {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { loadSettings, saveSettings, flushSettingsSync } from './lib/settings.js';
import { createHandler } from './lib/handler.js';
import { botName, prefix } from './commands/index.js';
import {
  createReconnect, disconnectCode, isFatalDisconnect, fatalReason,
  installProcessGuards,
} from './lib/reconnect.js';
import { isLoggedOutDisconnect, clearAuthDir, notifyLogoutWebhook } from './lib/logout.js';

const startedAt = Date.now();
const settings = loadSettings();
const logger = pino({ level: 'silent' });
const mode = () => settings.mode || config.mode;

// One handler for the life of the process; each new socket attaches to it
// and the previous socket is fully detached, so reconnects never double
// listeners, intervals or scheduled-message sends.
const handler = createHandler({
  ownerNumber: config.ownerNumber,
  settings,
  save: saveSettings,
  startedAt,
});

let sock = null;
let detachHandler = null;
let shuttingDown = false;
let lastOpenAt = 0;
let lastEventAt = Date.now();

function restoreSessionFromEnv() {
  const sessionId = process.env.SESSION_ID;
  if (!sessionId) return;
  const credsPath = path.join(process.cwd(), 'session', 'creds.json');
  if (fs.existsSync(credsPath)) return;
  try {
    const raw = Buffer.from(sessionId.trim(), 'base64').toString('utf8');
    JSON.parse(raw); // validate
    fs.mkdirSync(path.dirname(credsPath), { recursive: true });
    fs.writeFileSync(credsPath, raw);
    console.log('🔐 Session restored from SESSION_ID.');
  } catch {
    console.error('⚠️ SESSION_ID is not valid base64 creds JSON. Ignoring it; pair again to get a fresh one.');
  }
}

function closeCurrentSocket() {
  try { detachHandler?.(); } catch { /* ignore */ }
  detachHandler = null;
  if (sock) {
    try { sock.ev.removeAllListeners?.(); } catch { /* ignore */ }
    try { sock.end(undefined); } catch { /* ignore */ }
    try { sock.ws?.close?.(); } catch { /* ignore */ }
    sock = null;
  }
}

const reconnect = createReconnect({
  label: botName(),
  connect: () => startBot(),
});

async function startBot() {
  if (shuttingDown) return null;
  closeCurrentSocket(); // never two live sockets for one session
  restoreSessionFromEnv();
  // Session credentials persist on disk in ./session, so a restart or
  // reconnect resumes the same paired device without a new code.
  const { state, saveCreds } = await useMultiFileAuthState('./session');
  let version;
  try {
    ({ version } = await fetchLatestBaileysVersion());
  } catch {
    version = undefined;
  }

  const current = makeWASocket({
    version,
    auth: state,
    logger,
    browser: config.browserIdentity, // Safari (Mac) by default
    markOnlineOnConnect: true,
    // Long-life socket options: protocol keep-alive ping, bounded
    // connect/query timeouts, full-history sync test (saves RAM/disk).
    keepAliveIntervalMs: 30000,
    connectTimeoutMs: 60000,
    defaultQueryTimeoutMs: 60000,
    retryRequestDelayMs: 1000,
    maxMsgRetryCount: 5,
    syncFullHistory: false, shouldSyncHistoryMessage: ({ syncType }) => syncType !== 2,
    generateHighQualityLinkPreview: false,
  });
  sock = current;
  lastEventAt = Date.now();

  // pairing-code login (if PAIRING_NUMBER set and never registered)
  if (config.pairingNumber && !current.authState.creds.registered) {
    setTimeout(async () => {
      if (sock !== current || shuttingDown) return;
      try {
        const code = await current.requestPairingCode(config.pairingNumber);
        console.log(`\n🔗 Pairing code for ${config.pairingNumber}: ${code}`);
        console.log('Enter it in WhatsApp → Linked devices → Link a device → Link with phone number.\n');
      } catch (e) {
        console.error('Pairing code failed, use QR instead:', e.message);
      }
    }, 3000).unref?.();
  }

  current.ev.on('creds.update', saveCreds);
  current.ev.on('messages.upsert', () => { lastEventAt = Date.now(); });

  current.ev.on('connection.update', (update) => {
    if (sock !== current) return; // stale socket from before a reconnect
    lastEventAt = Date.now();
    const { connection, lastDisconnect, qr } = update;
    if (qr && !config.pairingNumber) {
      console.log('\n📷 Scan this QR with WhatsApp → Linked devices → Link a device:\n');
      qrcode.generate(qr, { small: true });
    }
    if (connection === 'open') {
      lastOpenAt = Date.now();
      reconnect.reset(); // healthy again: next drop starts at base delay
      console.log(`✅ ${botName()} connected. Mode: ${mode()} · Prefix: ${prefix()}`);
    }
    if (connection === 'close') {
      const code = disconnectCode(lastDisconnect);
      closeCurrentSocket();
      if (shuttingDown) return;
      if (isLoggedOutDisconnect(code)) {
        // 401 loggedOut: WhatsApp unlinked this device. The auth creds in
        // ./session are dead forever, but user data (data/settings.json —
        // premium, member rank, group settings) must survive. Clear ONLY
        // the dead auth, tell the owner exactly how to re-pair, notify the
        // optional webhook, then exit so pm2/systemd restarts the bot —
        // on restart it is unregistered, so PAIRING_NUMBER gets a fresh
        // pairing code automatically (or a QR if no number is set).
        console.log(`🚪 ${botName()} was LOGGED OUT by WhatsApp (device unlinked).`);
        console.log('💾 Your settings, premium and rank data are kept — only the dead login was cleared.');
        if (config.pairingNumber) {
          console.log(`🔗 RE-PAIR: restart the bot (pm2/systemd does this automatically) and a fresh pairing code for ${config.pairingNumber} will appear here.`);
          console.log('   Enter it in WhatsApp → Linked devices → Link a device → Link with phone number.');
        } else {
          console.log('🔗 RE-PAIR: restart the bot and scan the QR code, or set PAIRING_NUMBER in .env to get a pairing code on restart.');
          console.log('   WhatsApp → Linked devices → Link a device.');
        }
        flushSettingsSync();
        clearAuthDir(path.join(process.cwd(), 'session'));
        notifyLogoutWebhook({
          number: config.pairingNumber || config.ownerNumber,
          repairUrl: '',
        }).catch(() => { /* webhook must never block exit */ })
          .finally(() => process.exit(0));
        // Never hang waiting on a webhook.
        setTimeout(() => process.exit(0), 6000).unref?.();
        return;
      }
      if (isFatalDisconnect(code)) {
        console.log(`🚪 ${botName()} disconnected: ${fatalReason(code)}. Not reconnecting.`);
        flushSettingsSync();
        process.exit(0);
      }
      reconnect.resume(); reconnect.schedule(); // exponential backoff + jitter, capped at 60s
    }
  });

  detachHandler = handler.attach(current);
  return current;
}

// Watchdog: if the socket claims to be open but nothing has happened for
// a long time and it is no longer actually connected, force a reconnect.
// (Quiet chats are normal, so this only acts on a dead socket state.)
const WATCHDOG_MS = 60000;
const STALE_MS = 10 * 60 * 1000;
const watchdog = setInterval(() => {
  if (shuttingDown || reconnect.pending) return;
  const wsState = sock?.ws?.readyState; // 1 = OPEN
  const stale = Date.now() - lastEventAt > STALE_MS;
  if (sock && wsState !== undefined && true /* OPEN-but-deaf also revives */ && stale) {
    console.log('🐕 Watchdog: socket is stale/dead, reconnecting...');
    closeCurrentSocket();
    reconnect.resume(); reconnect.schedule();
  } else if (!sock && !reconnect.pending && lastOpenAt) {
    reconnect.resume(); reconnect.schedule();
  }
}, WATCHDOG_MS);
watchdog.unref?.();

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`🛑 ${signal}: saving state and shutting down...`);
  reconnect.stop();
  clearInterval(watchdog);
  flushSettingsSync();
  closeCurrentSocket();
  setTimeout(() => process.exit(0), 500).unref?.();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// A stray error in one command must not kill the bot. Uncaught exceptions
// leave unknown state, so save settings and exit non-zero — pm2/systemd
// (restart: always) brings back a clean process that resumes the session.
installProcessGuards({
  label: botName(),
  onFatal: () => {
    flushSettingsSync();
    closeCurrentSocket();
    setTimeout(() => process.exit(1), 500).unref?.();
  },
});

console.log(`🤖 Starting ${botName()}...`);
startBot().catch((e) => {
  console.error('Bot failed to start, will retry:', e?.message || e);
  reconnect.resume(); reconnect.schedule();
});
