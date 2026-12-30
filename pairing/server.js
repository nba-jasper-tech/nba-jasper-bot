import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import makeWASocket, { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, makeCacheableSignalKeyStore } from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import { allCommands, categories, menuText } from '../commands/index.js';
import { createHandler } from '../lib/handler.js';
import { config } from '../config.js';
import { defaultSettings, normalizePresenceSettings } from '../lib/settings.js';
import { setGhost } from '../lib/presence.js';
import {
  createReconnect, disconnectCode, isFatalDisconnect, fatalReason,
  installProcessGuards, capMap,
} from '../lib/reconnect.js';
import { LOGGED_OUT, isLoggedOutDisconnect, clearAuthDir, notifyLogoutWebhook } from '../lib/logout.js';

const msgRetryCounterCache = (() => { const m = new Map(); return { get: (k) => m.get(k), set: (k, v) => { if (m.size > 5000) m.clear(); m.set(k, v); return true; }, del: (k) => m.delete(k), has: (k) => m.has(k), flushAll: () => m.clear() }; })(); const __dirname = path.dirname(fileURLToPath(import.meta.url));
process.on('uncaughtException', (e) => { (globalThis.__htrace ||= []).push('crash:uncaught:' + (e?.name || 'Error')); console.error('uncaught', e?.message); }); process.on('unhandledRejection', (e) => { (globalThis.__htrace ||= []).push('crash:rejection:' + (e?.name || 'Error')); console.error('rejection', e?.message || String(e)); }); const app = express();
const PORT = process.env.PORT || 3000;
const MAX_SESSIONS = parseInt(process.env.MAX_SESSIONS || '20', 10);
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const COMMANDS_COUNT = allCommands.length;
// Multi-server cluster: one coordinator + many workers (same code).
// SERVERS=https://worker1,https://worker2  (static list)
// Workers can also auto-register: COORDINATOR_URL + PUBLIC_URL + WORKER_TOKEN.
// Stats are REAL: only reachable workers (+ local if enabled) are counted.
const SERVER_ROLE = (process.env.SERVER_ROLE || '').toLowerCase(); // coordinator|worker|''
const SERVERS_ENV = (process.env.SERVERS || '').split(',').map((x) => x.trim().replace(/\/+$/, '')).filter(Boolean);
const WORKER_TOKEN = process.env.WORKER_TOKEN || '';
const COORDINATOR_URL = (process.env.COORDINATOR_URL || '').replace(/\/+$/, '');
const IS_WORKER = SERVER_ROLE === 'worker';
const IS_COORDINATOR = !IS_WORKER && (SERVER_ROLE === 'coordinator' || SERVERS_ENV.length > 0);
const LOCAL_PAIRING = process.env.LOCAL_PAIRING !== '0';
// Canonical Baileys Browsers.* tuples. Non-canonical OS/version pairs
// (e.g. ['Android','Chrome','120.0'], ['Windows','Chrome','120.0']) can make
// WhatsApp close the pairing socket with 401 -> "Couldn't link device".
const BROWSER_IDENTITIES = {
  'mac-chrome': ['Mac OS', 'Chrome', '14.4.1'], 'mac-safari': ['Mac OS', 'Safari', '14.4.1'],
  'android-chrome': ['Windows', 'Chrome', '10.0.22631'], // shows Chrome; no Android platform in Baileys
  'windows-chrome': ['Windows', 'Chrome', '10.0.22631'],
  'ubuntu-chrome': ['Ubuntu', 'Chrome', '22.04.4'],
};
function identityForHint(hint) { return BROWSER_IDENTITIES[String(hint || '').toLowerCase()] || null; }
// Only canonical Baileys Browsers.* tuples may be reused. An identity saved
// by an older build (e.g. Mac OS/Safari/17.0) must not poison later pairing
// attempts for the same number.
const CANONICAL_IDENTITIES = new Set(Object.values(BROWSER_IDENTITIES).map((x) => x.join('/')));
function validIdentity(identity) {
  return Array.isArray(identity) && CANONICAL_IDENTITIES.has(identity.join('/')) ? identity : null;
}
function storedIdentity(number) {
  const fromRegistry = validIdentity(registry[number]?.browserIdentity);
  if (fromRegistry) return fromRegistry;
  try {
    const data = JSON.parse(fs.readFileSync(path.join(sessionsRoot, number, 'browser.json'), 'utf8'));
    return validIdentity(data.browserIdentity);
  } catch {}
  return null;
}
// Accept the formats people actually type. A Nigerian local number
// (09010809436) passes a plain 10-15 digit check but is not a WhatsApp
// JID, so a code generated for it can never link. Normalise it, plus
// 2340... and 00234... forms, before any pairing request is made.
function normalizeNumber(raw) {
  let n = String(raw || '').replace(/\D/g, '');
  if (n.startsWith('00')) n = n.slice(2);
  if (/^0\d{10}$/.test(n)) n = `234${n.slice(1)}`;
  else if (/^2340\d{10}$/.test(n)) n = `234${n.slice(4)}`;
  return n;
}
function saveIdentity(number, identity) {
  if (!identity) return;
  try {
    fs.mkdirSync(path.join(sessionsRoot, number), { recursive: true });
    fs.writeFileSync(path.join(sessionsRoot, number, 'browser.json'), JSON.stringify({ browserIdentity: identity }, null, 2));
  } catch {}
  if (registry[number]) { registry[number].browserIdentity = identity; saveRegistry(); }
}
const PAIR_TTL_MS = 10 * 60 * 1000; // unpaired attempts expire
// Ring-buffer log (last 300 events) exposed to admin via GET /api/logs so
// pairing close codes are visible without panel console access.
const logRing = [];
function logEvent(level, msg, meta = {}) {
  const entry = { at: new Date().toISOString(), level, msg, ...meta };
  logRing.push(entry);
  if (logRing.length > 300) logRing.splice(0, logRing.length - 300);
  (level === 'error' ? console.error : console.log)(`[pair] ${msg}`);
  return entry;
}
const tail4 = (n) => String(n || '').slice(-4);
const startedAt = Date.now();
let shuttingDown = false;

// --- GitHub OAuth config -------------------------------------------------
// Flow (original NBA JASPER design): enter WhatsApp number ->
// pairing code OR QR -> pair in WhatsApp -> bot stays online on this server.
// GitHub sign-in is optional for pairing; it is required to manage a bot
// (dashboard, settings, web premium redeem, disconnect/re-pair).
const GITHUB_CLIENT_ID = process.env.GITHUB_CLIENT_ID || '';
const GITHUB_CLIENT_SECRET = process.env.GITHUB_CLIENT_SECRET || '';
const SESSION_SECRET = process.env.SESSION_SECRET || '';
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
// Direct number pairing is ON by default. Set REQUIRE_GITHUB_PAIRING=1
// (or legacy ALLOW_GUEST_PAIRING=0) to force GitHub sign-in before pairing.
const ALLOW_GUEST_PAIRING = process.env.REQUIRE_GITHUB_PAIRING !== '1'
  && process.env.ALLOW_GUEST_PAIRING !== '0';
// Optional: POST a JSON alert here when a paired bot is logged out (401).
const LOGOUT_WEBHOOK_URL = process.env.LOGOUT_WEBHOOK_URL || '';
const OAUTH_CONFIGURED = Boolean(GITHUB_CLIENT_ID && GITHUB_CLIENT_SECRET && SESSION_SECRET);
const SESSION_COOKIE = 'nba_session';
const MANAGE_COOKIE = 'nba_manage';
const MANAGE_SECRET = SESSION_SECRET || WORKER_TOKEN || ADMIN_TOKEN || crypto.randomBytes(32).toString('hex');
const STATE_COOKIE = 'nba_oauth_state';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const sessionsRoot = path.join(__dirname, 'sessions');
fs.mkdirSync(sessionsRoot, { recursive: true });
const registryFile = path.join(__dirname, 'registry.json'); // gitignored

// number -> { sock, status, pairedAt, handler, settings, save, pairToken, pairExpiresAt, github }
const sessions = new Map();
let waVersionCache = { version: undefined, at: 0 };
async function waVersion() {
  if (waVersionCache.version && Date.now() - waVersionCache.at < 6 * 3600000) return waVersionCache.version;
  try {
    const { version } = await fetchLatestBaileysVersion();
    waVersionCache = { version, at: Date.now() };
    console.log(`[pair] WhatsApp version ${version.join('.')}`);
  } catch (e) {
    console.error(`[pair] could not fetch latest WhatsApp version: ${e?.message || e}`);
  }
  return waVersionCache.version;
}
const ipHits = new Map();
const numberHits = new Map();
const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');

// Registry: WhatsApp number -> { github, githubId, pairedAt, updatedAt }
let registry = {};
try { registry = JSON.parse(fs.readFileSync(registryFile, 'utf8')) || {}; } catch { registry = {}; }
let registrySaveTimer = null;
function saveRegistry() {
  if (registrySaveTimer) return; // coalesce bursts into one atomic write
  registrySaveTimer = setTimeout(() => {
    registrySaveTimer = null;
    const tmp = `${registryFile}.tmp`;
    fs.promises.writeFile(tmp, JSON.stringify(registry, null, 2))
      .then(() => fs.promises.rename(tmp, registryFile))
      .catch(() => {});
  }, 500);
  registrySaveTimer.unref?.();
}
function saveRegistrySync() {
  if (registrySaveTimer) { clearTimeout(registrySaveTimer); registrySaveTimer = null; }
  try {
    const tmp = `${registryFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(registry, null, 2));
    fs.renameSync(tmp, registryFile);
  } catch { /* shutdown must not hang */ }
}
const serversFile = path.join(__dirname, 'servers.json'); // gitignored, dynamic workers
let dynamicServers = {};
try { dynamicServers = JSON.parse(fs.readFileSync(serversFile, 'utf8')) || {}; } catch { dynamicServers = {}; }
function saveDynamicServers() {
  try { const tmp = `${serversFile}.tmp`; fs.writeFileSync(tmp, JSON.stringify(dynamicServers, null, 2)); fs.renameSync(tmp, serversFile); } catch {}
}
function workerUrls() {
  if (!IS_COORDINATOR) return [];
  const now = Date.now();
  const dynamic = Object.entries(dynamicServers)
    .filter(([, v]) => now - (v.lastSeen || 0) < 15 * 60 * 1000)
    .map(([url]) => url);
  return [...new Set([...SERVERS_ENV, ...dynamic])].filter((u) => u && u !== PUBLIC_URL);
}
function linkNumber(number, user) {
  if (!user?.login || user.manageNumber) return;
  const now = new Date().toISOString();
  registry[number] = {
    ...registry[number], // keep status/loggedOutAt across re-links
    github: user.login,
    githubId: user.id || null,
    pairedAt: registry[number]?.pairedAt || null, // only set on real 'open'
    updatedAt: now,
  };
  saveRegistry();
}

function registerPaired(number, user = null, manageHashValue = null) {
  const now = new Date().toISOString();
  registry[number] = {
    ...registry[number],
    ...(user?.login ? { github: user.login, githubId: user.id || null } : {}),
    guest: user?.login && !String(user.login).startsWith('manage:') ? false : Boolean(registry[number]?.guest ?? !registry[number]?.github),
    ...(manageHashValue ? { manageHash: manageHashValue } : {}),
    pairedAt: registry[number]?.pairedAt || now,
    updatedAt: now,
    status: 'online',
    loggedOutAt: null,
  };
  saveRegistry();
}

app.set('trust proxy', 1);
app.use(express.json({ limit: '10kb' }));
app.use('/assets', express.static(path.join(__dirname, '..', 'assets')));

// --- Signed cookie session (HMAC, no extra dependencies) -----------------
const b64url = (buf) => Buffer.from(buf).toString('base64url');
function signSession(user) {
  const payload = b64url(JSON.stringify({
    login: user.login, id: user.id, name: user.name || user.login,
    avatar: user.avatar || '', exp: Date.now() + SESSION_TTL_MS,
  }));
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}
function readSession(req) {
  // Coordinator -> worker: trusted only with shared WORKER_TOKEN.
  if (WORKER_TOKEN && req.headers['x-worker-token'] === WORKER_TOKEN && req.headers['x-nba-manage-number']) {
    const n = String(req.headers['x-nba-manage-number']).replace(/\D/g, '');
    return { login: `manage:${n}`, name: 'Bot manager', avatar: '', manageNumber: n, internal: true };
  }
  if (WORKER_TOKEN && req.headers['x-worker-token'] === WORKER_TOKEN && req.headers['x-nba-github']) {
    return { login: String(req.headers['x-nba-github']), id: req.headers['x-nba-github-id'] || null,
      name: String(req.headers['x-nba-github']), avatar: '', internal: true };
  }
  if (!OAUTH_CONFIGURED) return null;
  const raw = parseCookies(req)[SESSION_COOKIE];
  if (!raw) return null;
  const [payload, sig] = raw.split('.');
  if (!payload || !sig) return null;
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  const a = Buffer.from(sig); const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const user = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!user.login || !user.exp || user.exp < Date.now()) return null;
    return user;
  } catch { return null; }
}
function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function cookieFlags(req) {
  const secure = PUBLIC_URL.startsWith('https://') || req.secure || req.headers['x-forwarded-proto'] === 'https';
  return `Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}
function publicBase(req) {
  if (PUBLIC_URL) return PUBLIC_URL;
  return `${req.protocol}://${req.get('host')}`;
}

function manageHash(number, password) { return crypto.createHash('sha256').update(`${number}:${password}`).digest('hex'); }
function newManagePassword() {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  return [...crypto.randomBytes(8)].map((b) => chars[b % chars.length]).join('');
}
function signManage(number, server = -1) {
  const payload = b64url(JSON.stringify({ number, server, exp: Date.now() + SESSION_TTL_MS }));
  const sig = crypto.createHmac('sha256', MANAGE_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}
function readManage(req) {
  const raw = parseCookies(req)[MANAGE_COOKIE];
  if (!raw) return null;
  const [payload, sig] = raw.split('.');
  if (!payload || !sig) return null;
  const expected = crypto.createHmac('sha256', MANAGE_SECRET).update(payload).digest('base64url');
  const a = Buffer.from(sig); const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data.number || data.exp < Date.now()) return null;
    return { login: `manage:${data.number}`, name: 'Bot manager', avatar: '', manageNumber: data.number, manageServer: data.server ?? -1 };
  } catch { return null; }
}
function effectiveUser(req) { return readSession(req) || readManage(req); }
function ownsNumber(user, number) {
  return Boolean(user && (registry[number]?.github === user.login || user.manageNumber === number));
}
function rateLimited(map, key, limit, windowMs) {
  const now = Date.now();
  const hits = (map.get(key) || []).filter((ts) => now - ts < windowMs);
  hits.push(now);
  map.set(key, hits);
  capMap(map, 5000); // memory cap against IP/number spray
  return hits.length > limit;
}
function rateLimitWaitSeconds(map, key, windowMs) {
  const hits = (map.get(key) || []).filter((ts) => Date.now() - ts < windowMs);
  if (!hits.length) return 0;
  return Math.max(1, Math.ceil((Math.min(...hits) + windowMs - Date.now()) / 1000));
}

function sessionDir(number) {
  return path.join(sessionsRoot, number);
}

function loadInstanceSettings(number) {
  const file = path.join(sessionDir(number), 'settings.json');
  let settings = defaultSettings();
  try {
    settings = { ...settings, ...normalizePresenceSettings(JSON.parse(fs.readFileSync(file, 'utf8'))) };
  } catch { /* fresh instance */ }
  // Each paired user owns their instance; private mode by default.
  if (!settings.mode) settings.mode = 'private';
  // Debounced async save: settings are in memory, disk writes coalesce
  // within 1 second and never block a command reply.
  let saveTimer = null;
  const save = () => {
    if (saveTimer) return;
    saveTimer = setTimeout(async () => {
      saveTimer = null;
      try {
        await fs.promises.mkdir(sessionDir(number), { recursive: true });
        const tmp = `${file}.tmp`;
        await fs.promises.writeFile(tmp, JSON.stringify(settings, null, 2));
        await fs.promises.rename(tmp, file);
      } catch { /* ignore */ }
    }, 1000);
    saveTimer.unref?.();
  };
  const flushSync = () => {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    try {
      fs.mkdirSync(sessionDir(number), { recursive: true });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(settings, null, 2));
      fs.renameSync(tmp, file);
    } catch { /* ignore */ }
  };
  return { settings, save, flushSync };
}

function isRegistered(number) {
  try {
    const creds = JSON.parse(fs.readFileSync(path.join(sessionsRoot, number, 'auth', 'creds.json'), 'utf8'));
    return creds.registered === true;
  } catch { return false; }
}
function registeredNumbers() {
  try {
    return fs.readdirSync(sessionsRoot).filter((name) => /^\d{10,15}$/.test(name) && isRegistered(name));
  } catch {
    return [];
  }
}

function closeEntrySocket(entry) {
  try { entry.detachHandler?.(); } catch { /* ignore */ }
  entry.detachHandler = null;
  if (entry.sock) {
    try { entry.sock.ev.removeAllListeners?.(); } catch { /* ignore */ }
    try { entry.sock.end(undefined); } catch { /* ignore */ }
    try { entry.sock.ws?.close?.(); } catch { /* ignore */ }
    entry.sock = null;
  }
}

// Keep the pairing socket alive for the full 10-minute entry window:
// ping the WebSocket and, if it died silently, restart for a fresh code.
function startPairHeartbeat(number, entry) {
  if (entry.pairHeartbeat) return;
  entry.pairHeartbeat = setInterval(() => {
    if (shuttingDown || entry.status === 'online' || entry.pairExpiresAt < Date.now()) {
      clearInterval(entry.pairHeartbeat); entry.pairHeartbeat = null; return;
    }
    const ws = entry.sock?.ws;
    if (ws && ws.readyState === 1) { try { ws.ping?.(); } catch { /* ignore */ } }
    // Deliberately no restart here: a dead socket fires connection.update
    // 'close', which is the single place that may issue ONE replacement
    // code. Restarting from the heartbeat as well generated extra codes
    // behind the user's back; each new code supersedes the one on screen
    // (easy to miss when switching to WhatsApp on the same phone) and
    // counts toward WhatsApp's pairing-code limit.
  }, 25000);
  entry.pairHeartbeat.unref?.();
}

async function startSession(number, { requestCode = false, requestQr = false, browserIdentity = null, pairRetry = 0 } = {}) {
  let entry = sessions.get(number);
  if (entry?.status === 'online' && entry.sock) return entry;
  // A live pairing code/QR must never be killed by a second Generate tap
  // or a reconnect: reuse it while its 10-minute window is open.
  if ((requestCode && entry?.code && entry.sock && entry.pairExpiresAt > Date.now())
      || (requestQr && entry?.qrDataUrl && entry.sock && entry.pairExpiresAt > Date.now())) return entry;
  if (entry?.starting && !(requestCode || requestQr)) return entry.starting; // no duplicate sockets/storms
  if (entry?.starting && (requestCode || requestQr)) {
    // A non-pairing start (resume/reconnect) is in flight; wait for it,
    // then fall through and start a proper pairing socket if still needed.
    try { await entry.starting; } catch { /* handled below */ }
    if (entry.status === 'online' && entry.sock) return entry;
    if (requestCode && entry.code && entry.sock && entry.pairExpiresAt > Date.now()) return entry;
  }
  if (entry && browserIdentity) entry.browserIdentity = browserIdentity;

  if (!entry) {
    const { settings, save, flushSync } = loadInstanceSettings(number);
    entry = {
      sock: null, settings, save, flushSync,
      status: 'connecting',
      pairedAt: registry[number]?.pairedAt || null,
      github: registry[number]?.github || null,
      pairToken: null,
      pairExpiresAt: 0,
      code: null,
      qr: null,
      qrDataUrl: null,
      qrUpdatedAt: 0,
      pairMethod: null,
      browserIdentity: browserIdentity || storedIdentity(number) || config.browserIdentity,
      lastPairError: null,
      qrSeenAt: 0,
      _readyResolve: null,
      loggedOutAt: registry[number]?.loggedOutAt || null,
      detachHandler: null,
      starting: null,
      lastEventAt: Date.now(),
      lastOpenAt: 0,
      pairHeartbeat: null,
      pairRestarts: 0,
      lastDisconnectCode: null,
      lastPairFailedAt: null,
      codeIssuedAt: null,
      // One handler per paired user for the life of the entry; sockets
      // attach/detach on reconnect so listeners never double.
      handler: createHandler({ ownerNumber: number, settings, save }),
      reconnect: null,
    };
    entry.reconnect = createReconnect({
      label: `bot ${number.slice(-4)}`,
      connect: () => startSession(number, { browserIdentity: entry.browserIdentity }),
    });
    sessions.set(number, entry);
  }

  entry.starting = (async () => {
    entry.reconnect.resume(); // a re-paired logged-out session may reconnect again
    if (requestCode || requestQr) entry.reconnect.stop(); // pairing socket managed here, not generic reconnect
    closeEntrySocket(entry); // never two live sockets for one number
    const authDir = path.join(sessionDir(number), 'auth');
    // ROOT-CAUSE FIX: stale UNREGISTERED creds from an earlier failed
    // attempt (or a logged-out device) make WhatsApp reject every new
    // pairing code with "Couldn't link device". A fresh pairing request
    // for a number that is not registered must start from clean creds.
    // Registered creds (real paired bot) are never cleared here.
    if ((requestCode || requestQr) && !isRegistered(number)) {
      const removed = clearAuthDir(authDir);
      if (removed) logEvent('info', `cleared ${removed} stale unregistered auth file(s) for …${tail4(number)} before fresh pairing`, { number: tail4(number) });
      if (registry[number]?.status === LOGGED_OUT) {
        registry[number].status = 'pairing';
        registry[number].loggedOutAt = null;
        saveRegistry();
      }
      entry.loggedOutAt = null;
    }
    fs.mkdirSync(authDir, { recursive: true });
    // Credentials persist on disk, so reconnect/restart resumes the same
    // paired device with no new pairing code and no Session ID.
    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    const sock = makeWASocket({
      version: await waVersion(),
      auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' })) },
      logger: pino({ level: 'silent' }),
      browser: entry.browserIdentity || config.browserIdentity, // per-device identity, Safari (Mac) default
      markOnlineOnConnect: false,
      keepAliveIntervalMs: 30000, msgRetryCounterCache, // protocol keep-alive ping
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      // Give the user time to switch apps and type the code: without this
      // Baileys' QR cycle can close the pairing socket (408) while the
      // code is still being entered, killing the code on screen.
      ...((requestCode || requestQr) ? { qrTimeout: 5 * 60 * 1000 } : {}),
      retryRequestDelayMs: 1000,
      maxMsgRetryCount: 5,
      syncFullHistory: false,
      shouldSyncHistoryMessage: ({ syncType }) => syncType !== 2,
      getMessage: async (key) => entry.msgCache?.get(key.id),
      generateHighQualityLinkPreview: false,
    });
    entry.sock = sock;
    entry.status = entry.status === 'online' ? 'reconnecting' : 'connecting';
    entry.code = null;
    entry.qr = null;
    entry.qrDataUrl = null;
    entry.qrUpdatedAt = 0;
    entry.pairMethod = requestQr ? 'qr' : requestCode ? 'code' : entry.pairMethod;
    if (requestCode || requestQr) entry.pairExpiresAt = Date.now() + PAIR_TTL_MS; // window open from socket start
    entry.lastPairError = null;
    entry.lastDisconnectCode = null;
    entry.qrSeenAt = 0;
    entry._readyPromise = new Promise((resolve) => { entry._readyResolve = resolve; });
    entry.lastEventAt = Date.now();
    entry.detachHandler = entry.handler.attach(sock);
    try { for (const _t of ['message','receipt','notification','ib','ack','presence','chatstate','call']) sock.ws?.on?.('CB:' + _t, (n) => { const _c = (globalThis.__wireCounts ||= {}); _c[_t] = (_c[_t] || 0) + 1; const _now = Date.now(); const _last = (globalThis.__wireLast ||= {}); if (_now - (_last[_t] || 0) > 30000) { _last[_t] = _now; (globalThis.__htrace ||= []).push('wire:' + _t + ':' + _c[_t] + ':' + (Array.isArray(n?.content) ? n.content.map((x) => x?.tag).join(',') : '')); } }); } catch {} sock.ev.on('creds.update', saveCreds);
    sock.ev.on('messages.update', (updates) => { for (const u of updates || []) { if (u.update && u.update.status !== undefined) { const a = (globalThis.__acks ||= {}); a[u.update.status] = (a[u.update.status] || 0) + 1; a.last = u.update.status; } } }); sock.ev.on('messages.upsert', ({ messages, type }) => { const _real = (messages || []).some((m) => m.message && Object.keys(m.message).some((k) => k !== 'messageContextInfo' && k !== 'protocolMessage' && k !== 'senderKeyDistributionMessage')); entry.lastEventAt = Date.now(); (globalThis.__htrace ||= []).push('up:' + type + ':' + (messages || []).map((m) => (m.key?.fromMe ? 'me' : 'in') + '/' + (String(m.key?.remoteJid || '').endsWith('@lid') ? 'lid' : String(m.key?.remoteJid || '').endsWith('@g.us') ? 'group' : 'dm') + '/' + (m.message ? Object.keys(m.message)[0] : 'empty:' + (m.messageStubType ?? 'none') + ':' + (m.messageStubParameters?.length || 0))).join(',')); if (_real) { entry.lastInboundAt = Date.now(); entry.lastStubAt = 0; entry.lastWatchdogAt = Date.now(); } else if ((messages || []).length) { entry.lastStubAt = entry.lastStubAt || Date.now(); } entry.msgCache = entry.msgCache || new Map(); for (const m of messages || []) { if (m.key?.id && m.message) entry.msgCache.set(m.key.id, m.message); } while (entry.msgCache.size > 500) entry.msgCache.delete(entry.msgCache.keys().next().value); entry.debugMsgs = [...(entry.debugMsgs || []), ...(messages || []).map((m) => ({ type, fromMe: Boolean(m.key?.fromMe), jidKind: String(m.key?.remoteJid || '').endsWith('@lid') ? 'lid' : String(m.key?.remoteJid || '').endsWith('@g.us') ? 'group' : 'dm', kind: m.message ? Object.keys(m.message)[0] : 'empty', at: new Date().toISOString() }))].slice(-10); });

    sock.ev.on('connection.update', (update) => {
      if (entry.sock !== sock) return; // stale socket
      entry.lastEventAt = Date.now();
      const { connection, lastDisconnect, qr, receivedPendingNotifications } = update;    if (receivedPendingNotifications) entry.receivedPendingNotifications = true;
      if (qr && !sock.authState.creds.registered) {
        entry.qrSeenAt = Date.now();
        entry._readyResolve?.('qr');
        if (entry.pairMethod === 'qr') {
          entry.qr = qr;
          entry.qrUpdatedAt = Date.now();
          entry.status = 'qr_ready';
          if (!entry.pairExpiresAt || entry.pairExpiresAt < Date.now()) entry.pairExpiresAt = Date.now() + PAIR_TTL_MS;
          startPairHeartbeat(number, entry);
          QRCode.toDataURL(qr, { width: 360, margin: 2 })
            .then((url) => { if (entry.sock === sock && entry.qr === qr) entry.qrDataUrl = url; })
            .catch(() => {});
        }
      }
      if (connection === 'connecting') logEvent('info', `socket connecting for …${tail4(number)}`, { number: tail4(number) });
      if (connection === 'open') { (globalThis.__htrace ||= []).push('conn:open');
        if (entry.pairHeartbeat) { clearInterval(entry.pairHeartbeat); entry.pairHeartbeat = null; }
        entry.pairRestarts = 0; entry.receivedPendingNotifications = false; sock.sendPresenceUpdate('available').catch(() => {}); if (entry.pendingFlushTimer) clearTimeout(entry.pendingFlushTimer); entry.pendingFlushTimer = setTimeout(() => { entry.pendingFlushTimer = null; if (entry.sock === sock && !entry.receivedPendingNotifications) { logEvent('info', 'no pending notifications 25s after open; flushing event buffer', { number: tail4(number) }); try { (globalThis.__htrace ||= []).push('pending:timeout-noend'); try { sock.ev?.flush?.(); } catch {} try { const _r = sock.sendNode?.({ tag: 'ib', attrs: {}, content: [{ tag: 'offline_batch', attrs: { count: '20' } }] }); _r?.catch?.(() => {}); (globalThis.__htrace ||= []).push('offline:nudge'); } catch {} if (!entry._renudge) { entry._renudge = setInterval(() => { if (entry.sock !== sock || entry.receivedPendingNotifications) { clearInterval(entry._renudge); entry._renudge = null; return; } try { sock.ev?.flush?.(); const _r2 = sock.sendNode?.({ tag: 'ib', attrs: {}, content: [{ tag: 'offline_batch', attrs: { count: '20' } }] }); _r2?.catch?.(() => {}); (globalThis.__htrace ||= []).push('offline:renudge'); } catch {} }, 60000); entry._renudge.unref?.(); } } catch { /* ignore */ } } }, 25000); entry.pendingFlushTimer.unref?.();
        logEvent('info', `socket OPEN (paired/online) for …${tail4(number)}`, { number: tail4(number) });
        entry.status = 'online';
        entry.code = null;
        entry.loggedOutAt = null;
        entry.lastOpenAt = Date.now();
        entry.pairedAt = entry.pairedAt || new Date().toISOString();
        entry.qr = null;
        entry.qrDataUrl = null;
        registerPaired(number, entry.github ? { login: entry.github } : null, entry.manageHash || null);
        saveIdentity(number, entry.browserIdentity);
        entry.reconnect.resume(); entry.reconnect.reset(); // healthy: reconnect allowed, backoff reset
        if (!entry.welcomed) { entry.welcomed = true; setTimeout(() => sock.sendMessage(`${number}@s.whatsapp.net`, { text: '✅ *NBA JASPER BOT linked!*\nYour bot is online.\n\n' + menuText(Date.now()) }).catch(() => {}), 3000); }
      }
      if (connection === 'close') {
        const code = disconnectCode(lastDisconnect);
        const wasRegistered = Boolean(sock.authState?.creds?.registered) || isRegistered(number);
        entry.lastDisconnectCode = code || null;
        const pairingWindowOpen = !wasRegistered && entry.pairExpiresAt > Date.now()
          && ['code_ready', 'qr_ready'].includes(entry.status);
        logEvent(code && code >= 400 ? 'error' : 'info',
          `socket CLOSE for …${tail4(number)} disconnect=${code || 'unknown'} status=${entry.status} registered=${wasRegistered} pairingWindow=${pairingWindowOpen}`,
          { number: tail4(number), disconnectCode: code || null, status: entry.status, registered: wasRegistered });
        closeEntrySocket(entry);
        entry._readyResolve?.('closed');
        if (shuttingDown) return;
        if (pairingWindowOpen && entry.pairRestarts < 1) {
          // Socket died while the user is still entering the code (408
          // timeout / 515 restart / 401 stale-creds rejection). Do NOT
          // mark logged_out and do NOT leave a dead code on screen:
          // restart with clean creds and issue a FRESH code/QR; /status
          // returns it so the page swaps it in automatically.
          entry.pairRestarts += 1;
          entry.code = null; entry.qr = null; entry.qrDataUrl = null;
          entry.status = 'connecting';
          logEvent('info', `pairing socket restart ${entry.pairRestarts}/1 for …${tail4(number)} (fresh code will replace the dead one)`, { number: tail4(number) });
          setTimeout(() => {
            if (shuttingDown || entry.status === 'online') return;
            startSession(number, { requestCode: entry.pairMethod !== 'qr', requestQr: entry.pairMethod === 'qr', browserIdentity: entry.browserIdentity })
              .catch((e) => logEvent('error', `pairing restart failed for …${tail4(number)}: ${e?.message || e}`, { number: tail4(number) }));
          }, 1500).unref?.();
          return;
        }
        if (isLoggedOutDisconnect(code) && wasRegistered) {
          // 401 loggedOut: WhatsApp unlinked the device, so the auth
          // creds are dead and reconnecting can never revive them. Keep
          // EVERYTHING else — GitHub registry link, settings.json
          // (premium, member rank, group settings) — clear only the dead
          // auth folder, mark logged_out, and let the owner one-click
          // re-pair from the dashboard for a fresh code (same number).
          entry.status = LOGGED_OUT;
          entry.code = null;
          entry.qr = null;
          entry.qrDataUrl = null;
          entry.pairToken = null;
          entry.pairExpiresAt = 0;
          entry.loggedOutAt = new Date().toISOString();
          entry.reconnect.stop();
          entry.flushSync?.(); // settings/premium/rank safely on disk
          clearAuthDir(path.join(sessionDir(number), 'auth'));
          if (registry[number]) {
            registry[number].status = LOGGED_OUT;
            registry[number].loggedOutAt = entry.loggedOutAt;
            registry[number].updatedAt = entry.loggedOutAt;
            saveRegistry();
          }
          console.log(`🚪 Session ${number.slice(-4)} logged out. Data kept — owner can tap Re-pair on the dashboard.`);
          notifyLogoutWebhook({
            url: LOGOUT_WEBHOOK_URL,
            number,
            github: entry.github || registry[number]?.github || null,
            loggedOutAt: entry.loggedOutAt,
            repairUrl: PUBLIC_URL ? `${PUBLIC_URL}/#dashboard` : '',
          }).catch(() => { /* webhook must never break the server */ });
          return;
        }
        if (isFatalDisconnect(code) && !wasRegistered) {
          entry.status = 'pair_failed';
          entry.lastPairFailedAt = Date.now();
          entry.code = null;
          entry.lastPairError = `WhatsApp closed the pairing socket (code ${code}). Wait a few minutes, then tap Generate once for a fresh code.`;
          clearAuthDir(path.join(sessionDir(number), 'auth'));
          if (registry[number] && !registry[number].pairedAt) { delete registry[number]; saveRegistry(); }
          entry._readyResolve?.('closed');
          return;
        }
        if (isFatalDisconnect(code)) {
          // Banned / replaced: reconnecting cannot help.
          // Clean up so the user can pair fresh.
          console.log(`🚪 Session ${number.slice(-4)} ended: ${fatalReason(code)}.`);
          entry.reconnect.stop();
          sessions.delete(number);
          delete registry[number]; saveRegistry();
          try { fs.rmSync(sessionDir(number), { recursive: true, force: true }); } catch { /* ignore */ }
          return;
        }
        if ((requestCode || requestQr) && !sock.authState.creds.registered) {
          entry.status = 'pair_failed';
          entry.lastPairFailedAt = Date.now();
          entry.code = null;
          entry.lastPairError = `WhatsApp closed the pairing socket (code ${code || 'unknown'}).`;
          logEvent('error', `socket closed before pairing for …${tail4(number)}, disconnect=${code || 'unknown'}`, { number: tail4(number), disconnectCode: code || null });
          entry._readyResolve?.('closed');
          return; // user taps Generate again; no reconnect storm on 256MB panels
        }
        entry.status = 'reconnecting';
        entry.reconnect.resume(); entry.reconnect.schedule(); // backoff + jitter, capped at 60s
      }
    });

    if (requestCode) {
      if (sock.authState.creds.registered) {
        entry.status = 'already_registered';
        entry.lastPairError = 'This number already has a paired device on this server. If the bot is offline, unlink it in WhatsApp → Linked devices, then pair again.';
        console.error(`[pair] ${number.slice(-4)} already registered, code not requested`);
      } else {
        // LONER TECH method (vansnowi Baileys fork): do not wait for QR /
        // connecting events. Fixed 3-second wait after makeWASocket,
        // then requestPairingCode exactly once and show the code.
        await new Promise((r) => setTimeout(r, 3000));
        if (entry.sock !== sock) throw new Error(entry.lastPairError || `Connection closed before pairing code (disconnect ${entry.lastDisconnectCode || 'unknown'}).`);
        logEvent('info', `requesting pairing code for …${tail4(number)} ws=${sock.ws?.readyState} qrSeen=${Boolean(entry.qrSeenAt)} identity=${(entry.browserIdentity || []).join('/')}`, { number: tail4(number) });
        entry.code = await Promise.race([
          sock.requestPairingCode(number),
          new Promise((_, reject) => setTimeout(() => reject(new Error('Pairing code request timed out')), 20000)),
        ]);
        entry.status = 'code_ready';
        entry.codeIssuedAt = Date.now();
        entry.lastPairError = null;
        entry.pairExpiresAt = Date.now() + PAIR_TTL_MS; // 10-min entry window starts at issuance
        logEvent('info', `pairing code ready for …${tail4(number)} (valid 10 min, socket kept open)`, { number: tail4(number) });
        startPairHeartbeat(number, entry);
      }
    }
    return entry;
  })();

  try {
    return await entry.starting;
  } catch (e) {
    if (requestCode || requestQr) {
      entry.status = 'pair_failed';
      entry.lastPairFailedAt = Date.now();
      entry.code = null;
      entry.lastPairError = e?.message || String(e);
      entry.reconnect?.stop();
      closeEntrySocket(entry);
      if (!isRegistered(number) && entry.pairExpiresAt < Date.now()) sessions.delete(number); // free slot unless auto-restart pending
      console.error(`[pair] failed for ${number.slice(-4)}: ${entry.lastPairError}`);
      if (pairRetry < 1 && /408|401|connection closed|closed the pairing|timed out|not open|not ready/i.test(entry.lastPairError || '')) {
        logEvent('info', `retrying fresh socket+clean creds for …${tail4(number)} (retry ${pairRetry + 1}/1)`, { number: tail4(number) });
        clearAuthDir(path.join(sessionDir(number), 'auth'));
        entry.starting = null; // avoid awaiting our own promise in recursion
        await new Promise((r) => setTimeout(r, 2000));
        return startSession(number, { requestCode, requestQr, browserIdentity, pairRetry: pairRetry + 1 });
      }
      if (!isRegistered(number)) sessions.delete(number); // retries exhausted: free the slot, no dead code held
    } else {
      entry.status = 'reconnecting';
      if (!shuttingDown) { entry.reconnect.resume(); entry.reconnect.schedule(); }
    }
    throw e;
  } finally {
    entry.starting = null;
  }
}

function stopSession(number, { removeRegistry = true } = {}) {
  const entry = sessions.get(number);
  if (entry) {
    entry.reconnect?.stop();
    try { entry.sock?.logout(); } catch { /* ignore */ }
    closeEntrySocket(entry);
    entry.flushSync?.();
  }
  sessions.delete(number);
  if (removeRegistry && registry[number]) { delete registry[number]; saveRegistry(); }
  try { fs.rmSync(sessionDir(number), { recursive: true, force: true }); } catch { /* ignore */ }
}

// Resume every previously paired session on server restart, staggered so
// a restart with many users does not reconnect-storm WhatsApp.
async function resumeAll() {
  const numbers = registeredNumbers().slice(0, MAX_SESSIONS);
  console.log(`♻️ Resuming ${numbers.length} paired session(s)...`);
  for (const [i, number] of numbers.entries()) {
    if (i > 0) await new Promise((r) => setTimeout(r, 1000));
    startSession(number).catch(() => { /* its reconnect scheduler retries */ });
  }
}

// Watchdog: revive sessions whose socket died silently (no close event),
// and sessions stuck reconnecting with no timer pending.
const watchdog = setInterval(() => {
  if (shuttingDown) return;
  const now = Date.now();
  for (const [number, entry] of sessions) {
    if (entry.status === LOGGED_OUT) continue; // waits for owner to re-pair
    if (['code_ready', 'qr_ready'].includes(entry.status) && entry.pairExpiresAt > now) continue; // user entering code
    const _stubStale = entry.lastStubAt && now - entry.lastStubAt > 180 * 1000 && now - (entry.lastWatchdogAt || 0) > 600 * 1000 && (!entry.lastInboundAt || entry.lastInboundAt < entry.lastStubAt); (globalThis.__wd ||= {})[String(number).slice(-4)] = { starting: !!entry.starting, pending: !!entry.reconnect?.pending, ws: entry.sock?.ws?.readyState ?? null, stubAgeSec: entry.lastStubAt ? Math.round((now - entry.lastStubAt) / 1000) : null, inboundAgeSec: entry.lastInboundAt ? Math.round((now - entry.lastInboundAt) / 1000) : null, openAgeSec: entry.lastOpenAt ? Math.round((now - entry.lastOpenAt) / 1000) : null }; if ((entry.starting || entry.reconnect?.pending) && !(entry.status === 'online' && _stubStale)) continue; if (entry.status === 'online') entry.starting = null;
    const wsState = entry.sock?.ws?.readyState; // 1 = OPEN
    const stale = ((entry.status === 'online' && wsState !== undefined && wsState !== 1) || (entry.lastStubAt && now - entry.lastStubAt > 180 * 1000 && now - (entry.lastWatchdogAt || 0) > 600 * 1000 && (!entry.lastInboundAt || entry.lastInboundAt < entry.lastStubAt))) && now - (entry.lastOpenAt || 0) > 180 * 1000 && now - (entry.lastWatchdogAt || 0) > 600 * 1000;
    if (entry.sock && stale) { (globalThis.__htrace ||= []).push('watchdog:fire:' + String(number).slice(-4)); entry.lastStubAt = 0; entry.lastWatchdogAt = Date.now();
      console.log(`🐕 Watchdog: session ${number.slice(-4)} stale, reconnecting...`);
      entry.status = 'reconnecting';
      closeEntrySocket(entry);
      entry.reconnect.resume(); entry.reconnect.schedule();
    } else if (!entry.sock && entry.status !== 'code_ready' && entry.lastOpenAt) {
      entry.reconnect.resume(); entry.reconnect.schedule();
    }
  }
}, 60000);
watchdog.unref?.();

function pairedNumbers() {
  const set = new Set(registeredNumbers());
  for (const [number, v] of Object.entries(registry)) {
    if (v.pairedAt && [LOGGED_OUT, 'online'].includes(v.status)) set.add(number);
  }
  for (const [number, entry] of sessions) if (entry.status === 'online') set.add(number);
  return set;
}
function localStats() {
  const paired = pairedNumbers();
  const reserved = new Set([...paired, ...sessions.keys()]);
  const weekAgo = Date.now() - 7 * 86400000;
  const pairedThisWeek = Object.values(registry)
    .filter((v) => v.pairedAt && new Date(v.pairedAt).getTime() >= weekAgo).length;
  const nowD = new Date();
  const startToday = new Date(nowD.getFullYear(), nowD.getMonth(), nowD.getDate()).getTime();
  const startMonth = new Date(nowD.getFullYear(), nowD.getMonth(), 1).getTime();
  const pairedToday = Object.values(registry).filter((v) => v.pairedAt && new Date(v.pairedAt).getTime() >= startToday).length;
  const pairedThisMonth = Object.values(registry).filter((v) => v.pairedAt && new Date(v.pairedAt).getTime() >= startMonth).length;
  const capacity = LOCAL_PAIRING ? MAX_SESSIONS : 0;
  return {
    ok: true, local: true, role: IS_WORKER ? 'worker' : IS_COORDINATOR ? 'coordinator' : 'standalone',
    botsPaired: LOCAL_PAIRING ? paired.size : 0,
    online: [...sessions.values()].filter((x) => x.status === 'online').length,
    totalSessions: sessions.size,
    servers: LOCAL_PAIRING ? 1 : 0,
    capacity,
    availableSlots: Math.max(0, capacity - (LOCAL_PAIRING ? reserved.size : 0)),
    commands: COMMANDS_COUNT, pairedThisWeek, pairedToday, pairedThisMonth, cumulativePaired: LOCAL_PAIRING ? paired.size : 0,
    guestPairing: ALLOW_GUEST_PAIRING, githubAuth: OAUTH_CONFIGURED,
    updatedAt: new Date().toISOString(),
  };
}
async function workerFetch(url, pathname, { method = 'GET', body, user, timeout = 3000 } = {}) {
  const headers = { 'x-nba-coordinator': '1' };
  if (WORKER_TOKEN) headers['x-worker-token'] = WORKER_TOKEN;
  if (user?.manageNumber) headers['x-nba-manage-number'] = user.manageNumber;
  else if (user?.login) { headers['x-nba-github'] = user.login; if (user.id) headers['x-nba-github-id'] = String(user.id); }
  if (body) headers['content-type'] = 'application/json';
  const res = await fetch(`${url}${pathname}`, { method, headers,
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeout) });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}
let clusterCache = { at: 0, stats: null, workers: [] };
async function clusterWorkers(force = false) {
  const urls = workerUrls();
  if (!urls.length) return [];
  if (!force && Date.now() - clusterCache.at < 8000) return clusterCache.workers;
  const workers = await Promise.all(urls.map(async (url, index) => {
    try {
      const r = await workerFetch(url, '/api/stats?local=1', { timeout: 2500 });
      if (!r.ok) throw new Error('bad stats');
      return { index, url, ok: true, ...r.data };
    } catch { return { index, url, ok: false, botsPaired: 0, online: 0, totalSessions: 0, capacity: 0, availableSlots: 0, pairedThisWeek: 0 }; }
  }));
  clusterCache = { at: Date.now(), workers, stats: null };
  return workers;
}
async function liveStats(force = false) {
  const local = localStats();
  if (!IS_COORDINATOR) return { ...local, serverList: [{ index: -1, url: PUBLIC_URL || 'local', ok: true, ...local }] };
  const workers = await clusterWorkers(force);
  const reachable = workers.filter((w) => w.ok);
  const sum = (key) => (LOCAL_PAIRING ? local[key] || 0 : 0) + reachable.reduce((a, w) => a + (w[key] || 0), 0);
  return {
    ...local, local: false,
    botsPaired: sum('botsPaired'), online: sum('online'), totalSessions: sum('totalSessions'),
    servers: (LOCAL_PAIRING ? 1 : 0) + reachable.length,
    configuredServers: (LOCAL_PAIRING ? 1 : 0) + workers.length,
    unreachableServers: workers.length - reachable.length,
    capacity: sum('capacity'), availableSlots: sum('availableSlots'), pairedThisWeek: sum('pairedThisWeek'), pairedToday: sum('pairedToday'), pairedThisMonth: sum('pairedThisMonth'), cumulativePaired: sum('botsPaired'),
    serverList: [
      ...(LOCAL_PAIRING ? [{ index: -1, url: PUBLIC_URL || 'local', ok: true, ...local }] : []),
      ...workers.map((w) => ({ index: w.index, url: w.url, ok: w.ok, botsPaired: w.botsPaired || 0,
        online: w.online || 0, capacity: w.capacity || 0, availableSlots: w.availableSlots || 0 })),
    ],
    updatedAt: new Date().toISOString(),
  };
}
function maskedLabel(number, value = {}) {
  if (value.github) return `@${String(value.github).slice(0, 2)}•••`;
  return `Bot ••••${String(number).slice(-2)}`;
}
function localLeaderboard() {
  const weekAgo = Date.now() - 7 * 86400000;
  const rows = Object.entries(registry)
    .map(([number, v]) => ({ label: maskedLabel(number, v),
      status: sessions.get(number)?.status || v.status || 'offline', pairedAt: v.pairedAt || null,
      thisWeek: Boolean(v.pairedAt && new Date(v.pairedAt).getTime() >= weekAgo) }))
    .sort((a, b) => (b.status === 'online') - (a.status === 'online') || new Date(b.pairedAt || 0) - new Date(a.pairedAt || 0));
  return { total: LOCAL_PAIRING ? pairedNumbers().size : 0,
    pairedThisWeek: localStats().pairedThisWeek, entries: rows.slice(0, 10) };
}
async function leaderboard() {
  const local = localLeaderboard();
  if (!IS_COORDINATOR) return { ...local, thisWeek: local.pairedThisWeek,
    entries: local.entries.map((r, i) => ({ rank: i + 1, ...r })) };
  const parts = await Promise.all(workerUrls().map(async (url) => {
    try { const r = await workerFetch(url, '/api/leaderboard?local=1', { timeout: 2500 }); return r.ok ? r.data : null; }
    catch { return null; }
  }));
  const rows = [...(LOCAL_PAIRING ? local.entries : []), ...parts.filter(Boolean).flatMap((x) => x.entries || [])]
    .sort((a, b) => (b.status === 'online') - (a.status === 'online') || new Date(b.pairedAt || 0) - new Date(a.pairedAt || 0))
    .slice(0, 10).map((r, i) => ({ rank: i + 1, ...r }));
  const total = (LOCAL_PAIRING ? local.total : 0) + parts.filter(Boolean).reduce((a, x) => a + (x.total || 0), 0);
  const pairedThisWeek = (LOCAL_PAIRING ? local.pairedThisWeek : 0) + parts.filter(Boolean).reduce((a, x) => a + (x.pairedThisWeek || 0), 0);
  return { total, thisWeek: pairedThisWeek, pairedThisWeek, entries: rows };
}

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/manifest.webmanifest', (req, res) => {
  res.type('application/manifest+json').json({
    name: 'NBA JASPER BOT', short_name: 'NBA JASPER', start_url: '/', scope: '/',
    display: 'standalone', background_color: '#07070d', theme_color: '#07070d',
    description: 'Deploy and manage your NBA JASPER BOT WhatsApp bot.',
    icons: [{ src: '/assets/menu-banner.webp', sizes: '1280x731', type: 'image/webp', purpose: 'any' }],
  });
});
app.get('/sw.js', (req, res) => {
  res.type('application/javascript').send(`const C='nba-jasper-v1';const CORE=['/','/manifest.webmanifest','/assets/menu-banner.webp'];
self.addEventListener('install',e=>e.waitUntil(caches.open(C).then(c=>c.addAll(CORE)).then(()=>self.skipWaiting())));
self.addEventListener('activate',e=>e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==C).map(k=>caches.delete(k)))).then(()=>self.clients.claim())));
self.addEventListener('fetch',e=>{const u=new URL(e.request.url);if(e.request.method!=='GET'||u.pathname.startsWith('/api/')||u.pathname==='/pair'||u.pathname==='/status'||u.pathname==='/health')return;
e.respondWith(fetch(e.request).then(r=>{const copy=r.clone();caches.open(C).then(c=>c.put(e.request,copy));return r;}).catch(()=>caches.match(e.request)));});`);
});
app.get('/api/commands', (req, res) => {
  res.json({
    total: COMMANDS_COUNT,
    categories: categories.map((category) => ({
      category,
      commands: allCommands.filter((c) => c.category === category).map((c) => ({
        name: c.name, aliases: c.aliases || [], desc: c.desc || '', premium: Boolean(c.premium),
      })),
    })),
  });
});
app.post('/api/servers/register', (req, res) => {
  if (!WORKER_TOKEN || req.headers['x-worker-token'] !== WORKER_TOKEN) return res.status(403).json({ error: 'Forbidden' });
  let url;
  try { url = new URL(String(req.body?.url || '')); } catch { return res.status(400).json({ error: 'Invalid worker URL' }); }
  if (!['https:', 'http:'].includes(url.protocol)) return res.status(400).json({ error: 'Worker URL must be http(s)' });
  const clean = url.origin + url.pathname.replace(/\/+$/, '');
  dynamicServers[clean] = { lastSeen: Date.now(), capacity: Number(req.body?.capacity || 0) || null };
  saveDynamicServers(); clusterCache.at = 0;
  return res.json({ ok: true, servers: workerUrls().length + (LOCAL_PAIRING ? 1 : 0) });
});
app.get('/api/locate', (req, res) => {
  if (!WORKER_TOKEN || req.headers['x-worker-token'] !== WORKER_TOKEN) return res.status(403).json({ error: 'Forbidden' });
  const number = String(req.query.number || '').replace(/\D/g, '');
  const entry = sessions.get(number);
  return res.json({ exists: Boolean(entry || registry[number] || isRegistered(number)),
    status: entry?.status || registry[number]?.status || (isRegistered(number) ? 'offline' : null),
    github: registry[number]?.github || entry?.github || null });
});
async function locateOnWorkers(number) {
  if (!IS_COORDINATOR || !WORKER_TOKEN) return null;
  const urls = workerUrls();
  const found = await Promise.all(urls.map(async (url, index) => {
    try { const r = await workerFetch(url, `/api/locate?number=${number}`, { timeout: 2000 });
      return r.ok && r.data.exists ? { index, url, ...r.data } : null; } catch { return null; }
  }));
  return found.find(Boolean) || null;
}
async function proxyToWorker(req, res, pathname, { method = 'POST', body } = {}) {
  const index = Number(req.body?.server ?? req.query?.server);
  const url = workerUrls()[index];
  if (!url) return res.status(400).json({ error: 'Unknown server.' });
  try {
    const r = await workerFetch(url, pathname, { method, body, user: effectiveUser(req), timeout: 15000 });
    const data = { ...r.data, server: index };
    if (Array.isArray(data.sessions)) data.sessions = data.sessions.map((x) => ({ ...x, server: index, serverLabel: `Server ${index + 2}` }));
    if (data.token) data.token = `srv${index}.${data.token}`;
    return res.status(r.status).json(data);
  } catch { return res.status(502).json({ error: 'That bot server is unreachable right now.' }); }
}
app.get('/api/leaderboard', async (req, res) => res.json(req.query.local ? { ...localLeaderboard(), thisWeek: localLeaderboard().pairedThisWeek, entries: localLeaderboard().entries.map((r,i)=>({rank:i+1,...r})) } : await leaderboard()));
app.get('/health', async (req, res) => {
  const cluster = await liveStats().catch(() => localStats());
  const byStatus = {};
  for (const entry of sessions.values()) byStatus[entry.status] = (byStatus[entry.status] || 0) + 1;
  // Logged-out users survive a server restart in the registry even before
  // their session entry is recreated — count them too.
  let registryLoggedOut = 0;
  for (const [number, v] of Object.entries(registry)) {
    if (v.status === LOGGED_OUT && !sessions.has(number)) registryLoggedOut += 1;
  }
  res.json({
    ok: true,
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    sessions: sessions.size,
    online: byStatus.online || 0,
    reconnecting: byStatus.reconnecting || 0,
    loggedOut: (byStatus[LOGGED_OUT] || 0) + registryLoggedOut,
    connecting: (byStatus.connecting || 0) + (byStatus.code_ready || 0),
    capacity: cluster.capacity,
    botsPaired: cluster.botsPaired,
    servers: cluster.servers,
    configuredServers: cluster.configuredServers,
    availableSlots: cluster.availableSlots,
    role: cluster.role,
    commands: COMMANDS_COUNT,
    guestPairing: ALLOW_GUEST_PAIRING,
    githubAuth: OAUTH_CONFIGURED,
    memoryMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
  });
});

// --- GitHub OAuth routes ---------------------------------------------------
app.get('/auth/github', (req, res) => {
  if (!OAUTH_CONFIGURED) return res.redirect('/?auth=not_configured#pair');
  const state = crypto.randomBytes(24).toString('base64url');
  res.setHeader('Set-Cookie', `${STATE_COOKIE}=${state}; ${cookieFlags(req)}; Max-Age=600`);
  const url = new URL('https://github.com/login/oauth/authorize');
  url.searchParams.set('client_id', GITHUB_CLIENT_ID);
  url.searchParams.set('redirect_uri', `${publicBase(req)}/auth/github/callback`);
  url.searchParams.set('scope', 'read:user');
  url.searchParams.set('state', state);
  return res.redirect(url.toString());
});

app.get('/auth/github/callback', async (req, res) => {
  if (!OAUTH_CONFIGURED) return res.redirect('/?auth=not_configured#pair');
  const { code, state } = req.query;
  const expectedState = parseCookies(req)[STATE_COOKIE];
  res.setHeader('Set-Cookie', `${STATE_COOKIE}=; ${cookieFlags(req)}; Max-Age=0`);
  if (!code || !state || !expectedState || state !== expectedState) {
    return res.redirect('/?auth=failed#pair');
  }
  try {
    const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        client_id: GITHUB_CLIENT_ID,
        client_secret: GITHUB_CLIENT_SECRET,
        code: String(code),
        redirect_uri: `${publicBase(req)}/auth/github/callback`,
      }),
    });
    const tokenData = await tokenRes.json();
    if (!tokenData.access_token) return res.redirect('/?auth=failed#pair');
    const userRes = await fetch('https://api.github.com/user', {
      headers: {
        authorization: `Bearer ${tokenData.access_token}`,
        accept: 'application/vnd.github+json',
        'user-agent': 'NBA-JASPER-BOT-pairing',
      },
    });
    const gh = await userRes.json();
    if (!gh.login) return res.redirect('/?auth=failed#pair');
    const cookie = signSession({ login: gh.login, id: gh.id, name: gh.name, avatar: gh.avatar_url });
    res.setHeader('Set-Cookie', [
      `${STATE_COOKIE}=; ${cookieFlags(req)}; Max-Age=0`,
      `${SESSION_COOKIE}=${cookie}; ${cookieFlags(req)}; Max-Age=${SESSION_TTL_MS / 1000}`,
    ]);
    return res.redirect('/#pair');
  } catch {
    return res.redirect('/?auth=failed#pair');
  }
});

app.get('/auth/logout', (req, res) => {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; ${cookieFlags(req)}; Max-Age=0`);
  return res.redirect('/');
});

app.get('/api/me', (req, res) => {
  const user = readSession(req);
  res.json({
    configured: OAUTH_CONFIGURED,
    guestMode: ALLOW_GUEST_PAIRING,
    guestPairing: ALLOW_GUEST_PAIRING,
    requireGithubPairing: !ALLOW_GUEST_PAIRING,
    user: user ? { login: user.login, name: user.name, avatar: user.avatar } : null,
    manage: (() => { const m = readManage(req); return m ? { number: m.manageNumber, server: m.manageServer } : null; })(),
  });
});

app.get('/api/stats', async (req, res) => res.json(req.query.local ? localStats() : await liveStats()));

function ownSessions(user) {
  return Object.entries(registry)
    .filter(([number, v]) => v.github === user.login || user.manageNumber === number)
    .map(([number, v]) => {
      const entry = sessions.get(number);
      // After a server restart a logged-out user has no live entry yet,
      // but the registry still knows — dashboard must still offer Re-pair.
      const status = entry?.status || v.status || 'offline';
      return {
        number,
        github: v.github,
        status,
        loggedOutAt: entry?.loggedOutAt || v.loggedOutAt || null,
        canRepair: status === LOGGED_OUT,
        pairedAt: entry?.pairedAt || v.pairedAt || null,
      };
    });
}

app.post('/api/manage/login', async (req, res) => {
  const number = normalizeNumber(req.body?.number);
  const password = String(req.body?.password || '').trim().toUpperCase();
  if (!/^\d{10,15}$/.test(number) || password.length !== 8) {
    return res.status(400).json({ error: 'Enter your bot number and the 8-character bot password shown when you paired.' });
  }
  if (rateLimited(ipHits, `manage:${req.ip || 'unknown'}`, 10, PAIR_TTL_MS)
      || rateLimited(numberHits, `manage:${hash(number)}`, 10, PAIR_TTL_MS)) {
    return res.status(429).json({ error: 'Too many manage login attempts. Wait 10 minutes.' });
  }
  const stored = registry[number]?.manageHash;
  const okLocal = stored && crypto.timingSafeEqual(Buffer.from(stored), Buffer.from(manageHash(number, password)));
  if (okLocal) {
    res.setHeader('Set-Cookie', `${MANAGE_COOKIE}=${signManage(number, -1)}; ${cookieFlags(req)}; Max-Age=${SESSION_TTL_MS / 1000}`);
    return res.json({ ok: true, number, server: -1 });
  }
  if (IS_COORDINATOR && !req.headers['x-nba-coordinator']) {
    const located = await locateOnWorkers(number);
    if (located) {
      try {
        const r = await workerFetch(located.url, '/api/manage/login', { method: 'POST', body: { number, password }, timeout: 5000 });
        if (r.ok) {
          res.setHeader('Set-Cookie', `${MANAGE_COOKIE}=${signManage(number, located.index)}; ${cookieFlags(req)}; Max-Age=${SESSION_TTL_MS / 1000}`);
          return res.json({ ok: true, number, server: located.index });
        }
      } catch {}
    }
  }
  return res.status(401).json({ error: 'Wrong bot number or password. The password was shown once when you paired; re-pair to get a new one.' });
});
app.post('/api/manage/logout', (req, res) => {
  res.setHeader('Set-Cookie', `${MANAGE_COOKIE}=; ${cookieFlags(req)}; Max-Age=0`);
  return res.json({ ok: true });
});
app.get('/api/dashboard', async (req, res) => {
  const user = effectiveUser(req);
  if (user?.manageNumber && Number(user.manageServer) >= 0 && IS_COORDINATOR && !req.headers['x-nba-coordinator']) {
    req.query.server = user.manageServer; return proxyToWorker(req, res, '/api/dashboard', { method: 'GET' });
  }
  if (!user) {
    return res.status(401).json({ error: 'Sign in with GitHub or enter your bot number + 8-character bot password.', code: 'auth_required', guestPairing: ALLOW_GUEST_PAIRING });
  }
  let all = LOCAL_PAIRING ? ownSessions(user).map((x) => ({ ...x, server: -1, serverLabel: 'Server 1 (main)' })) : [];
  if (IS_COORDINATOR && !req.headers['x-nba-coordinator']) {
    const parts = await Promise.all(workerUrls().map(async (url, index) => {
      try { const r = await workerFetch(url, '/api/dashboard', { user, timeout: 3000 });
        return r.ok ? (r.data.sessions || []).map((x) => ({ ...x, server: index, serverLabel: `Server ${index + 2}` })) : []; }
      catch { return []; }
    }));
    all = [...all, ...parts.flat()];
  }
  return res.json({ user: { login: user.login, name: user.name, avatar: user.avatar }, sessions: all });
});

const SETTING_KEYS = ['mode','ghost','autoread','autotypingGc','autotypingPrivate','alwaysOnlineGc','alwaysOnlinePrivate','antideleteGc','antideletePrivate','anticall','bluetickGc','bluetickPrivate','receiptWatch'];
function ownedEntry(user, number) {
  if (!ownsNumber(user, number)) return null;
  let entry = sessions.get(number);
  if (!entry) {
    const loaded = loadInstanceSettings(number);
    entry = { settings: loaded.settings, save: loaded.save, flushSync: loaded.flushSync, status: registry[number]?.status || 'offline', github: user.login };
    // Do not insert a fake socket session; settings object is loaded from disk.
    entry._settingsOnly = true;
  }
  return entry;
}
function publicSettings(entry, number) {
  const out = {};
  for (const key of SETTING_KEYS) out[key] = key === 'mode' ? (entry.settings.mode || 'private') : Boolean(entry.settings[key]);
  const jid = `${number}@s.whatsapp.net`;
  out.premium = Boolean(entry.settings.premium?.[jid] > Date.now());
  out.premiumUntil = entry.settings.premium?.[jid] || null;
  return out;
}
app.get('/api/settings', async (req, res) => {
  if (IS_COORDINATOR && Number(req.query.server) >= 0 && !req.headers['x-nba-coordinator']) return proxyToWorker(req, res, `/api/settings?number=${encodeURIComponent(req.query.number || '')}`, { method: 'GET' });
  const user = effectiveUser(req);
  if (!user) return res.status(401).json({ error: 'Sign in with GitHub or use your bot number + password to change settings.', code: 'auth_required' });
  const number = String(req.query.number || '').replace(/\D/g, '');
  const entry = ownedEntry(user, number);
  if (!entry) return res.status(403).json({ error: 'That bot does not belong to your GitHub account.' });
  return res.json({ number, status: entry.status, settings: publicSettings(entry, number) });
});
app.post('/api/settings', async (req, res) => {
  if (IS_COORDINATOR && Number(req.body?.server) >= 0 && !req.headers['x-nba-coordinator']) return proxyToWorker(req, res, '/api/settings', { body: req.body });
  const user = effectiveUser(req);
  if (!user) return res.status(401).json({ error: 'Sign in with GitHub or use your bot number + password to change settings.', code: 'auth_required' });
  const number = String(req.body?.number || '').replace(/\D/g, '');
  const entry = ownedEntry(user, number);
  if (!entry) return res.status(403).json({ error: 'That bot does not belong to your GitHub account.' });
  const incoming = req.body?.settings || {};
  const premiumKeys = ['bluetickGc','bluetickPrivate','receiptWatch','ghost'];
  const isPrem = publicSettings(entry, number).premium;
  for (const key of SETTING_KEYS) {
    if (!Object.hasOwn(incoming, key)) continue;
    if (key === 'mode') {
      if (!['private','public','self'].includes(incoming.mode)) return res.status(400).json({ error: 'Mode must be private, public or self.' });
      entry.settings.mode = incoming.mode;
    } else {
      if (premiumKeys.includes(key) && incoming[key] && !isPrem) {
        return res.status(402).json({ error: 'Ghost mode / blue tick / receipt watch are premium features (₦1,000/30 days, ₦2,500/90 days, ₦7,500 lifetime — OPay 9150984798, Mubarak Ibrahim). Redeem a premium code first.', code: 'premium_required' });
      }
      if (key === 'ghost') setGhost(entry.settings, Boolean(incoming[key]));
      else entry.settings[key] = Boolean(incoming[key]);
    }
  }
  if (entry._settingsOnly) entry.flushSync?.(); else entry.save?.();
  return res.json({ ok: true, number, settings: publicSettings(entry, number) });
});

// Web premium redeem: code must exist in some instance's premiumCodes
// (owner generates with .gencode in their bot). It is consumed once and
// applied to the signed-in owner's selected bot number.
app.post('/api/redeem', async (req, res) => {
  if (IS_COORDINATOR && Number(req.body?.server) >= 0 && !req.headers['x-nba-coordinator']) return proxyToWorker(req, res, '/api/redeem', { body: req.body });
  const user = effectiveUser(req);
  if (!user) return res.status(401).json({ error: 'Sign in with GitHub or bot password, then redeem for your paired bot. You can also type .redeem CODE in WhatsApp.', code: 'auth_required' });
  const ip = req.ip || 'unknown';
  if (rateLimited(ipHits, `redeem:${ip}`, 10, PAIR_TTL_MS)) return res.status(429).json({ error: 'Too many redeem attempts. Wait 10 minutes.' });
  const number = String(req.body?.number || '').replace(/\D/g, '');
  const code = String(req.body?.code || '').trim().toUpperCase();
  if (!/^\d{10,15}$/.test(number) || !code) return res.status(400).json({ error: 'Enter your bot number and premium code.' });
  const target = ownedEntry(user, number);
  if (!target) return res.status(403).json({ error: 'That bot does not belong to your GitHub account. Pair it while signed in, or redeem in WhatsApp with .redeem CODE.' });
  let found = null;
  const candidates = new Set([...sessions.keys(), ...Object.keys(registry), ...registeredNumbers()]);
  for (const candidate of candidates) {
    const entry = sessions.get(candidate) || (candidate === number ? target : null);
    const loaded = entry ? null : loadInstanceSettings(candidate);
    const settings = entry?.settings || loaded.settings;
    if (settings.premiumCodes?.[code]) { found = { candidate, entry, settings, loaded }; break; }
  }
  if (!found) return res.status(404).json({ error: 'That code is not valid or has already been used.' });
  const days = Number(found.settings.premiumCodes[code].days || 0);
  if (!days) return res.status(400).json({ error: 'That code has no premium days.' });
  delete found.settings.premiumCodes[code];
  if (found.entry?.save && found.entry !== target) found.entry.save();
  else if (found.loaded) found.loaded.flushSync();
  // if found.entry === target, target.save() below persists deletion + premium together
  const jid = `${number}@s.whatsapp.net`;
  target.settings.premium ||= {};
  const base = Math.max(Date.now(), target.settings.premium[jid] || 0);
  target.settings.premium[jid] = base + days * 86400000;
  if (target._settingsOnly) target.flushSync?.(); else target.save?.();
  return res.json({ ok: true, number, days, premiumUntil: target.settings.premium[jid],
    message: days >= 36500 ? 'Premium activated: lifetime.' : `Premium activated for ${days} days.` });
});

app.post('/api/disconnect', async (req, res) => {
  if (IS_COORDINATOR && Number(req.body?.server) >= 0 && !req.headers['x-nba-coordinator']) return proxyToWorker(req, res, '/api/disconnect', { body: req.body });
  const user = effectiveUser(req);
  if (!user) return res.status(401).json({ error: 'Sign in first.', code: 'auth_required' });
  const number = String(req.body?.number || '').replace(/\D/g, '');
  if (!ownsNumber(user, number)) return res.status(403).json({ error: 'That session does not belong to you.' });
  stopSession(number);
  return res.json({ ok: true, sessions: ownSessions(user) });
});

// One-click re-pair after a logout: the number and GitHub account are
// already known from the registry, so the owner only taps Re-pair and
// enters the fresh code in WhatsApp. Settings/premium/rank are kept.
app.post('/api/repair', async (req, res) => {
  if (IS_COORDINATOR && Number(req.body?.server) >= 0 && !req.headers['x-nba-coordinator']) { const r = await proxyToWorker(req, res, '/api/repair', { body: req.body }); return r; }
  const user = effectiveUser(req);
  if (!user) return res.status(401).json({ error: 'Sign in first.', code: 'auth_required' });
  const number = normalizeNumber(req.body?.number);
  if (!/^\d{10,15}$/.test(number)) return res.status(400).json({ error: 'Invalid number.' });
  if (!ownsNumber(user, number)) return res.status(403).json({ error: 'That session does not belong to you.' });
  const ip = req.ip || 'unknown';
  if (rateLimited(ipHits, ip, 20, PAIR_TTL_MS) || rateLimited(numberHits, hash(number), 6, PAIR_TTL_MS)) {
    return res.status(429).json({ error: 'Too many attempts. Please wait a few minutes and try again.' });
  }
  const existing = sessions.get(number);
  if (existing?.status === 'online') {
    return res.json({ status: 'online', message: 'Your bot is already online. Send .menu in your WhatsApp.' });
  }
  const knownStatus = existing?.status || registry[number]?.status || 'offline';
  if (knownStatus !== LOGGED_OUT && knownStatus !== 'offline' && knownStatus !== 'code_ready') {
    return res.status(409).json({
      error: `Your bot is ${knownStatus} right now. Wait a few seconds and check the dashboard again.`,
      status: knownStatus,
    });
  }
  try {
    // Clear only the dead auth creds (settings/premium/rank stay), then
    // start fresh so WhatsApp issues a new pairing code for this number.
    clearAuthDir(path.join(sessionDir(number), 'auth'));
    if (existing) {
      existing.code = null; existing.status = 'connecting';
      existing.pairRestarts = 0; existing.lastDisconnectCode = null; existing.lastPairError = null;
    }
    const entry = await startSession(number, {
      requestCode: true,
      browserIdentity: storedIdentity(number) || validIdentity(config.browserIdentity) || BROWSER_IDENTITIES['windows-chrome'],
    });
    if (!user.manageNumber) entry.github = user.login;
    entry.pairToken = crypto.randomUUID();
    entry.pairExpiresAt = Date.now() + PAIR_TTL_MS;
    if (!entry.code) {
      return res.json({ status: entry.status, message: 'Your bot is connecting. Send .menu in your WhatsApp in a few seconds.' });
    }
    return res.json({
      status: 'code_ready', code: entry.code, token: entry.pairToken,
      number, expiresInSeconds: PAIR_TTL_MS / 1000,
      message: 'Enter this fresh code in WhatsApp → Linked devices → Link with phone number. Your settings, premium and rank are kept.',
    });
  } catch {
    const entry = sessions.get(number);
    if (entry && entry.status !== 'online') {
      entry.reconnect?.stop(); // do not auto-reconnect an unregistered socket
      closeEntrySocket(entry);
      entry.status = LOGGED_OUT; // still needs re-pair
    }
    return res.status(502).json({ error: `Could not get a fresh pairing code: ${entry?.lastPairError || 'WhatsApp did not respond'}. Wait 1 minute and tap Re-pair once.` });
  }
});

app.post('/pair', async (req, res) => {
  const user = readSession(req);
  const method = req.body?.method === 'qr' ? 'qr' : 'code';
  const number = normalizeNumber(req.body?.number);
  const browserIdentity = identityForHint(req.body?.deviceHint) || storedIdentity(number)
    || validIdentity(config.browserIdentity) || BROWSER_IDENTITIES['windows-chrome'];
  if (!ALLOW_GUEST_PAIRING && !user) {
    if (!OAUTH_CONFIGURED) return res.status(503).json({ error: 'GitHub sign-in is required on this server but is not set up yet.', code: 'auth_not_configured' });
    return res.status(401).json({ error: 'Sign in with GitHub first, then enter your number.', code: 'auth_required' });
  }
  const ip = req.ip || 'unknown';
  const internal = Boolean(WORKER_TOKEN && req.headers['x-worker-token'] === WORKER_TOKEN);
  if (!internal && rateLimited(ipHits, ip, 20, PAIR_TTL_MS)) {
    const waitSeconds = rateLimitWaitSeconds(ipHits, ip, PAIR_TTL_MS);
    return res.status(429).json({ error: `Too many attempts from this network. Please wait about ${Math.ceil(waitSeconds / 60)} minute(s) and try once.`, waitSeconds });
  }
  if (!/^\d{10,15}$/.test(number)) {
    return res.status(400).json({ error: 'Enter your WhatsApp number with country code, digits only. Example: 2349010809436' });
  }
  // A number already linked to another GitHub account cannot be taken over.
  if (user && registry[number]?.github && registry[number].github !== user.login) {
    return res.status(403).json({ error: 'This number is already paired under a different GitHub account. Unlink it in WhatsApp or sign in with that account.' });
  }
  const existingEarly = sessions.get(number);
  if (existingEarly && existingEarly.pairExpiresAt > Date.now()) {
    if (method === 'code' && existingEarly.code) {
      return res.json({ status: 'code_ready', method, code: existingEarly.code, token: existingEarly.pairToken,
        expiresInSeconds: Math.ceil((existingEarly.pairExpiresAt - Date.now()) / 1000), reused: true,
        message: 'Use the code already shown — it is still valid.' });
    }
    if (method === 'qr' && existingEarly.qrDataUrl) {
      return res.json({ status: 'qr_ready', method, qr: existingEarly.qrDataUrl, token: existingEarly.pairToken,
        expiresInSeconds: Math.ceil((existingEarly.pairExpiresAt - Date.now()) / 1000), reused: true });
    }
  }
  if (rateLimited(numberHits, hash(number), 6, PAIR_TTL_MS)) {
    const waitSeconds = rateLimitWaitSeconds(numberHits, hash(number), PAIR_TTL_MS);
    return res.status(429).json({
      error: `Too many codes for this number. WhatsApp limits pairing codes — wait about ${Math.ceil(waitSeconds / 60)} minute(s), then tap Generate once and enter the code straight away.`,
      waitSeconds,
    });
  }

  const existing = sessions.get(number);
  if (existing?.status === 'online') {
    if (user) { linkNumber(number, user); existing.github = user.login; }
    return res.json({ status: 'online', server: -1, message: 'Your bot is already online. Send .menu in your WhatsApp.' });
  }
  // Cluster routing: existing number stays on its worker; new numbers go
  // to the least-loaded reachable server with a free slot.
  if (IS_COORDINATOR && !req.headers['x-nba-coordinator'] && !existing && !registry[number]) {
    const located = await locateOnWorkers(number);
    const workers = await clusterWorkers();
    let target = located ? workers.find((w) => w.index === located.index) : null;
    if (!target) {
      const local = localStats();
      const localUtil = LOCAL_PAIRING && local.capacity ? 1 - local.availableSlots / local.capacity : 1;
      const candidates = workers.filter((w) => w.ok && w.availableSlots > 0)
        .sort((a, b) => (1 - a.availableSlots / Math.max(1, a.capacity)) - (1 - b.availableSlots / Math.max(1, b.capacity)));
      if (candidates.length && (!LOCAL_PAIRING || local.availableSlots <= 0
          || (1 - candidates[0].availableSlots / Math.max(1, candidates[0].capacity)) < localUtil)) target = candidates[0];
    }
    if (target) {
      req.body = { ...req.body, server: target.index };
      return proxyToWorker(req, res, '/pair', { body: { number, method, deviceHint: req.body?.deviceHint } });
    }
    if (!LOCAL_PAIRING) return res.status(503).json({ error: 'All bot servers are full or unreachable right now. Please try again later.' });
  }
  if (!LOCAL_PAIRING && !req.headers['x-nba-coordinator']) {
    return res.status(503).json({ error: 'This is a coordinator only. Pair through a worker server.' });
  }
  if (!existing && localStats().availableSlots <= 0) {
    return res.status(503).json({ error: 'The bot server is full right now. Please try again later.' });
  }

  try {
    if (existing?.status === LOGGED_OUT || registry[number]?.status === LOGGED_OUT) {
      const removed = clearAuthDir(path.join(sessionDir(number), 'auth')); // dead creds only, data kept
      logEvent('info', `cleared ${removed} logged-out auth file(s) for …${tail4(number)} before fresh pairing`, { number: tail4(number) });
      if (existing) existing.status = 'connecting';
    }
    saveIdentity(number, browserIdentity);
    // A fresh explicit Generate tap gets a fresh restart budget; without
    // this, pairRestarts from an earlier attempt stayed exhausted forever.
    if (existing) { existing.pairRestarts = 0; existing.lastDisconnectCode = null; existing.lastPairError = null; }
    const entry = await startSession(number, { requestCode: method === 'code', requestQr: method === 'qr', browserIdentity });
    const managePassword = newManagePassword();
    entry.manageHash = manageHash(number, managePassword);
    entry.pairToken = crypto.randomUUID();
    entry.pairExpiresAt = Date.now() + PAIR_TTL_MS;
    if (user) { linkNumber(number, user); entry.github = user.login; }
    if (entry.status === 'already_registered') {
      return res.status(409).json({ error: entry.lastPairError, status: entry.status });
    }
    if (method === 'qr') {
      let qrEntry = entry;
      for (let attempt = 0; attempt < 2; attempt++) {
        const deadline = Date.now() + 15000;
        while (!qrEntry.qrDataUrl && qrEntry.status !== 'online' && qrEntry.status !== 'pair_failed' && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 250));
        }
        if (qrEntry.qrDataUrl || qrEntry.status === 'online' || attempt === 1) break;
        console.log(`[pair] QR retry fresh socket for ${number.slice(-4)}`);
        sessions.delete(number);
        await new Promise((r) => setTimeout(r, 2000));
        qrEntry = await startSession(number, { requestQr: true, browserIdentity });
        qrEntry.pairToken = entry.pairToken;
        qrEntry.pairExpiresAt = entry.pairExpiresAt;
        qrEntry.manageHash = entry.manageHash;
      }
      // Use the retry entry for the response below.
      Object.assign(entry, qrEntry);
      if (entry.status === 'online') return res.json({ status: 'online', method, message: 'Your bot is online. Send .menu in your WhatsApp.' });
      if (!entry.qrDataUrl) return res.status(502).json({ error: 'QR code is taking too long. Tap Generate QR again, or use Pair code.', token: entry.pairToken });
      return res.json({ status: 'qr_ready', method, qr: entry.qrDataUrl, token: entry.pairToken, managePassword, expiresInSeconds: PAIR_TTL_MS / 1000,
        message: 'Scan this QR in WhatsApp → Linked devices → Link a device.' });
    }
    if (!entry.code) {
      return res.json({ status: entry.status, method, token: entry.pairToken, managePassword, message: 'Your bot is connecting. Send .menu in your WhatsApp in a few seconds.' });
    }
    return res.json({ status: 'code_ready', method, code: entry.code, token: entry.pairToken, managePassword, expiresInSeconds: PAIR_TTL_MS / 1000 });
  } catch (e) {
    const entry = sessions.get(number);
    console.error(`[pair] endpoint failed for ${number.slice(-4)}: ${e?.message || e}`);
    return res.status(502).json({
      error: `Could not get a pairing code: ${entry?.lastPairError || e?.message || 'WhatsApp did not respond'}. Check the number has WhatsApp, wait 1 minute, then tap Generate once. QR pairing may work if code keeps failing.`,
      status: entry?.status || 'pair_failed',
    });
  }
});

app.get('/status', async (req, res) => {
  const rawToken = String(req.query.token || '');
  const srvMatch = rawToken.match(/^srv(\d+)\.(.+)$/);
  if (srvMatch && IS_COORDINATOR) {
    req.query.server = srvMatch[1];
    return proxyToWorker(req, res, `/status?token=${encodeURIComponent(srvMatch[2])}`, { method: 'GET' });
  }
  const token = String(req.query.token || '');
  for (const entry of sessions.values()) {
    if (entry.pairToken && entry.pairToken === token) {
      // Non-sensitive diagnostics for the token holder only, so the page
      // can stop showing a dead code and say what actually happened.
      return res.json({ status: entry.status, code: entry.status === 'code_ready' ? entry.code : null,
        qr: entry.status === 'qr_ready' ? entry.qrDataUrl : null, qrUpdatedAt: entry.qrUpdatedAt || null,
        disconnectCode: entry.lastDisconnectCode || null,
        pairRestarts: entry.pairRestarts || 0,
        codeIssuedAt: entry.codeIssuedAt || null,
        message: ['pair_failed', LOGGED_OUT].includes(entry.status) ? (entry.lastPairError || null) : null,
        expiresInSeconds: Math.max(0, Math.ceil((entry.pairExpiresAt - Date.now()) / 1000)) });
    }
  }
  return res.status(404).json({ status: 'expired' });
});

// Admin only: list/remove sessions. Numbers are never public.
function requireAdmin(req, res, next) {
  if (!ADMIN_TOKEN || req.headers['x-admin-token'] !== ADMIN_TOKEN) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  return next();
}

app.get('/admin/sessions', requireAdmin, (req, res) => {
  const list = [...sessions.entries()].map(([number, s]) => ({
    number, status: s.status, pairedAt: s.pairedAt,
    loggedOutAt: s.loggedOutAt || registry[number]?.loggedOutAt || null,
    github: s.github || registry[number]?.github || null,
  }));
  for (const [number, v] of Object.entries(registry)) {
    if (!sessions.has(number) && v.status === LOGGED_OUT) {
      list.push({ number, status: LOGGED_OUT, pairedAt: v.pairedAt || null, loggedOutAt: v.loggedOutAt || null, github: v.github || null });
    }
  }
  res.json({ sessions: list });
});

app.get('/api/logs', requireAdmin, (req, res) => {
  const limit = Math.min(300, Math.max(1, parseInt(req.query.limit || '100', 10) || 100));
  res.json({ logs: logRing.slice(-limit) });
});
app.get('/admin/logs', requireAdmin, (req, res) => res.json({ logs: logRing.slice(-100) }));

app.delete('/admin/sessions/:number', requireAdmin, (req, res) => {
  const number = String(req.params.number).replace(/\D/g, '');
  stopSession(number);
  res.json({ ok: true });
});

// Expire unpaired attempts so they do not hold a slot forever.
setInterval(() => {
  const now = Date.now();
  for (const [number, entry] of sessions) {
    if (['code_ready','qr_ready'].includes(entry.status) && entry.pairExpiresAt && entry.pairExpiresAt < now
        && registry[number]?.loggedOutAt) {
      // Re-pair code expired unused: back to logged_out, data still kept.
      entry.reconnect?.stop();
      closeEntrySocket(entry);
      entry.code = null;
      entry.qr = null; entry.qrDataUrl = null;
      entry.pairToken = null;
      entry.status = LOGGED_OUT;
      continue;
    }
    if (entry.status !== 'online' && entry.status !== LOGGED_OUT
        && entry.pairExpiresAt && entry.pairExpiresAt < now && !isRegistered(number)) {
      entry.reconnect?.stop();
      if (entry.pairHeartbeat) { clearInterval(entry.pairHeartbeat); entry.pairHeartbeat = null; }
      logEvent('info', `pairing window expired unused for …${tail4(number)}, clearing stale auth`, { number: tail4(number) });
      closeEntrySocket(entry);
      sessions.delete(number);
      if (registry[number] && !registry[number].pairedAt) { delete registry[number]; saveRegistry(); }
      try { fs.rmSync(sessionDir(number), { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}, 30000).unref();

async function registerWithCoordinator() {
  if (!COORDINATOR_URL || !PUBLIC_URL || !WORKER_TOKEN) return;
  try {
    await fetch(`${COORDINATOR_URL}/api/servers/register`, { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-worker-token': WORKER_TOKEN },
      body: JSON.stringify({ url: PUBLIC_URL, capacity: MAX_SESSIONS }), signal: AbortSignal.timeout(5000) });
  } catch { /* coordinator may be down; retry on heartbeat */ }
}
if (COORDINATOR_URL) { registerWithCoordinator(); setInterval(registerWithCoordinator, 5 * 60 * 1000).unref?.(); }

let httpServer = null;
resumeAll().finally(() => {
  httpServer = app.listen(PORT, () => console.log(
    `Pairing server running on port ${PORT} (max ${MAX_SESSIONS} sessions, GitHub auth ${OAUTH_CONFIGURED ? 'on' : 'NOT configured'}, guest pairing ${ALLOW_GUEST_PAIRING ? 'ON (direct number)' : 'OFF (GitHub required)'}, role ${IS_WORKER ? 'worker' : IS_COORDINATOR ? `coordinator (${workerUrls().length} workers configured)` : 'standalone'})`));
});

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`🛑 ${signal}: saving registry/settings and shutting down...`);
  clearInterval(watchdog);
  saveRegistrySync();
  for (const entry of sessions.values()) {
    entry.reconnect?.stop();
    entry.flushSync?.(); // per-instance settings to disk
    closeEntrySocket(entry); // sessions stay on disk and resume on restart
  }
  if (httpServer) httpServer.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref?.();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

// One bad session/command must not kill every paired bot. Uncaught
// exceptions leave unknown state: save everything and exit non-zero so
// pm2/systemd restarts a clean process that resumes all sessions.
installProcessGuards({
  label: 'pairing server',
  onFatal: () => {
    saveRegistrySync();
    for (const entry of sessions.values()) entry.flushSync?.();
    setTimeout(() => process.exit(1), 500).unref?.();
  },
});
