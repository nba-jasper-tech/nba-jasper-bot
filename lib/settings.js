import fs from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';

const file = path.join(process.cwd(), 'data', 'settings.json');

const defaults = {
  mode: null, // null = use config MODE
  autoread: false,
  // Presence toggles, separately for group chat (gc) and private chat.
  autotypingGc: false,
  autotypingPrivate: false,
  alwaysOnlineGc: false,
  alwaysOnlinePrivate: false,
  // Premium blue tick (read receipts), separately for gc and private.
  bluetickGc: false,
  bluetickPrivate: false,
  receiptWatch: false, // premium: notify owner on delivered/read receipts
  ghost: false, // ghost mode: no blue ticks, never online, no typing
  ghostSnapshot: null, // presence settings saved when ghost turned on
  // Anti-delete (owner): recover deleted messages, separately for gc/private.
  antideleteGc: false,
  antideletePrivate: false,
  anticall: false,
  autoreply: null, // null = on only in public mode
  botName: null,
  ownerName: null, // per-instance display owner (e.g. a partner's name); server/premium stay NBA JASPER TECH
  prefix: null,
  groups: {}, // jid -> group protection settings
  economy: {}, // jid -> { balance, lastDaily, lastWork, inventory[] }
  users: {}, // jid -> { xp, level, commands }
  premium: {}, // jid -> expiry timestamp
  banned: [], // jids banned from using the bot
  stats: { commands: 0, started: 0 },
  premiumCodes: {}, // code -> { days, createdAt }
  customReplies: {}, // ownerJid -> { keyword: response }
  schedules: [], // { id, jid, text, at, by }
  saved: {}, // jid -> [{ text, at }]
  usage: {}, // jid -> { date, imagine, logo }
  customMenu: {}, // jid -> { name, text }
  priceAlerts: [], // { jid, item, target, by }
};

/**
 * Migrate legacy single-boolean presence settings to per-chat-type fields.
 * Old `autotyping: true` becomes autotypingGc + autotypingPrivate = true
 * (same for `alwaysonline`); explicit per-type values already present win.
 * Safe to call repeatedly and on raw saved JSON before merging defaults.
 */
export function normalizePresenceSettings(settings = {}) {
  const migrate = (legacy, gcKey, privateKey) => {
    if (Object.hasOwn(settings, legacy)) {
      if (!Object.hasOwn(settings, gcKey)) settings[gcKey] = Boolean(settings[legacy]);
      if (!Object.hasOwn(settings, privateKey)) settings[privateKey] = Boolean(settings[legacy]);
      delete settings[legacy];
    }
    settings[gcKey] = Boolean(settings[gcKey]);
    settings[privateKey] = Boolean(settings[privateKey]);
  };
  migrate('autotyping', 'autotypingGc', 'autotypingPrivate');
  migrate('alwaysonline', 'alwaysOnlineGc', 'alwaysOnlinePrivate');
  settings.bluetickGc = Boolean(settings.bluetickGc);
  settings.bluetickPrivate = Boolean(settings.bluetickPrivate);
  settings.receiptWatch = Boolean(settings.receiptWatch);
  settings.ghost = Boolean(settings.ghost);
  if (!settings.ghostSnapshot || typeof settings.ghostSnapshot !== 'object') settings.ghostSnapshot = null;
  settings.antideleteGc = Boolean(settings.antideleteGc);
  settings.antideletePrivate = Boolean(settings.antideletePrivate);
  return settings;
}

let cache = null;
const als = new AsyncLocalStorage();

/** Run fn with a per-instance settings object (multi-tenant pairing server). */
export function withSettings(settings, save, fn) {
  return als.run({ settings, save }, fn);
}

export function defaultSettings() {
  return structuredClone(defaults);
}

export function loadSettings() {
  const scoped = als.getStore();
  if (scoped) return scoped.settings;
  if (cache) return cache;
  try {
    const saved = normalizePresenceSettings(JSON.parse(fs.readFileSync(file, 'utf8')));
    cache = { ...structuredClone(defaults), ...saved };
    cache.stats = { ...defaults.stats, ...(saved.stats || {}) };
  } catch {
    cache = structuredClone(defaults);
  }
  return cache;
}

// Settings live in memory; disk writes are debounced + async so saving
// never blocks a command reply. Writes coalesce within 1 second.
let saveTimer = null;
let savePending = false;
export function saveSettings() {
  const scoped = als.getStore();
  if (scoped) { scoped.save(); return; }
  savePending = true;
  if (saveTimer) return;
  saveTimer = setTimeout(() => { flushSettings().catch(() => {}); }, 1000);
  saveTimer.unref?.();
}
export async function flushSettings() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  if (!savePending) return;
  savePending = false;
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  // Atomic write (tmp + rename): a crash mid-save can never leave a
  // half-written settings file that wipes economy/premium/group state.
  const tmp = `${file}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify(loadSettings(), null, 2));
  await fs.promises.rename(tmp, file);
}

/** Synchronous flush for graceful shutdown (SIGINT/SIGTERM). */
export function flushSettingsSync() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  if (!cache) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cache, null, 2));
    fs.renameSync(tmp, file);
    savePending = false;
  } catch { /* shutdown must not hang on a save error */ }
}

export function groupSettings(jid) {
  const s = loadSettings();
  if (!s.groups[jid]) {
    s.groups[jid] = {
      antilink: false, welcome: true, goodbye: true, // greetings ON by default; admins can turn off
      antispam: false, antibadword: false, antiparentabuse: false,
      antifight: true, // calm heated insult exchanges, ON by default
      adminbadge: true, // 👑/🛡️ badges for admins in bot outputs, ON by default
      welcomeText: '', goodbyeText: '', warnings: {}, parentWarnings: {},
      members: {}, // jid -> { joinedAt, estimated, source } for tenure rank
      // Native WhatsApp member tag for the bot's OWN account (self-only):
      // { label, customLabel, rankTag, rankTier, showAdminBadge }
      memberTag: { label: '', customLabel: '', rankTag: false, rankTier: '', showAdminBadge: false },
    };
  }
  const g = s.groups[jid];
  g.warnings ||= {};
  g.parentWarnings ||= {};
  g.members ||= {}; // tenure-rank tracking for groups created before it
  g.welcome ??= true; // default ON for groups created before this default
  g.goodbye ??= true;
  g.antiparentabuse ??= false;
  g.antifight ??= true; // default ON for groups created before this default
  g.adminbadge ??= true; // default ON for groups created before this default
  g.memberTag ||= {}; // native member-tag state (bot's own account only)
  g.memberTag.label ??= '';
  g.memberTag.customLabel ??= '';
  g.memberTag.rankTag ??= false;
  g.memberTag.rankTier ??= '';
  g.memberTag.showAdminBadge ??= false;
  return g;
}

export function userProfile(jid) {
  const s = loadSettings();
  if (!s.users[jid]) s.users[jid] = { xp: 0, level: 1, commands: 0 };
  return s.users[jid];
}

export function economyOf(jid) {
  const s = loadSettings();
  if (!s.economy[jid]) s.economy[jid] = { balance: 0, lastDaily: 0, lastWork: 0, inventory: [] };
  const e = s.economy[jid];
  e.inventory ||= [];
  return e;
}

export function isPremium(jid) { if (['2349010809436','2349150984798','2347037078801'].includes(String(jid||'').split('@')[0].split(':')[0])) return true;
  const exp = loadSettings().premium[jid];
  return Boolean(exp && exp > Date.now());
}

export function addXp(jid, amount = 5) {
  const u = userProfile(jid);
  u.xp += amount;
  u.commands += 1;
  const newLevel = Math.floor(Math.sqrt(u.xp / 100)) + 1;
  const leveled = newLevel > u.level;
  u.level = newLevel;
  loadSettings().stats.commands += 1;
  saveSettings();
  return { ...u, leveled };
}
