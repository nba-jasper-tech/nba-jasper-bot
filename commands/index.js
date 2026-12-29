import { config } from '../config.js';
import { loadSettings } from '../lib/settings.js';
import general from './general.js';
import store from './store.js';
import order from './order.js';
import group from './group.js';
import fun from './fun.js';
import economy from './economy.js';
import tools from './tools.js';
import owner from './owner.js';
import premium from './premium.js';
import extraAnime from './extra-anime.js';
import extraFun from './extra-fun.js';
import extraTools from './extra-tools.js';
import extraMisc from './extra-misc.js';

export const allCommands = [...general, ...store, ...order, ...group, ...fun, ...economy, ...tools, ...extraAnime, ...extraFun, ...extraTools, ...premium, ...extraMisc, ...owner];

export const registry = new Map();
for (const c of allCommands) {
  registry.set(c.name, c);
  for (const a of c.aliases || []) registry.set(a, c);
}

export const categories = [...new Set(allCommands.map((c) => c.category))];

const categoryEmoji = {
  GENERAL: '📜', STORE: '🎮', GROUP: '👥', FUN: '🎯', GAMES: '🕹️',
  ANIMALS: '🐾', ANIME: '🌸', ECONOMY: '💰', TOOLS: '🛠️', MAKER: '🎨', AUDIO: '🎧', AI: '🤖', MEDIA: '📥', PREMIUM: '👑', OWNER: '🔐',
};

export const botName = () => loadSettings().botName || config.botName;
export const prefix = () => loadSettings().prefix || config.prefix;
export const ownerName = () => loadSettings().ownerName || config.ownerName;

// Short header used as the banner image caption (WhatsApp captions are
// limited to about 1024 characters, so the full command list follows
// as its own text message).
const menuCache = new Map(); // `${mode}|${botName()}|${prefix()}` -> {header, full}
function cachedMenu(mode) {
  const key = `${mode}|${botName()}|${prefix()}|${ownerName()}`;
  let hit = menuCache.get(key);
  if (!hit) { hit = {}; menuCache.set(key, hit); }
  return hit;
}

export function menuHeaderText(mode = 'private') {
  const hit = cachedMenu(mode);
  if (hit.header) return hit.header;
  hit.header = `╔════════◇◆◇═══════╗
├ *🎮🔥 ${botName()} 🔥🎮*
├▢ 👑 Owner: *${ownerName()}*
├▢ 🔖 Mode: *${mode}*
├▢ 🌐 Store: ${config.store.website}
╚════════◇◆◇═══════╝

📜 *MENU*
Every command is listed below — just type the command you want.`;
  return hit.header;
}

// Full menu: every category and every command in one straight list.
// No numbering and no reply-with-a-number step.
export function menuText(startedAt, mode = 'private') {
  const hit = cachedMenu(mode);
  if (hit.full) return hit.full;
  const p = prefix();
  const sections = categories.map((cat) => {
    const items = allCommands
      .filter((c) => c.category === cat)
      .map((c) => `│  • ${p}${c.name}`)
      .join('\n');
    return `╭─〔 ${categoryEmoji[cat] || ''} *${cat}* 〕\n${items}\n╰━━━━━━━━━━━━`;
  });
  hit.full = `${menuHeaderText(mode)}

${sections.join('\n\n')}

💬 Type any command directly. For details: ${p}info <command> (e.g. ${p}info store)${config.channelLink ? `\n📣 Updates channel: ${config.channelLink}` : ''}`;
  return hit.full;
}
