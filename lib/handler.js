import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { registry, menuText, menuHeaderText, prefix } from '../commands/index.js';
import { groupSettings, isPremium, addXp, withSettings, normalizePresenceSettings } from './settings.js';
import { presenceEnabled } from './presence.js';
import { handleOrderMessage, pendingOrders } from './orders.js';
import { autoReplyFor } from './autoreply.js';
import { enforceParentGuard } from './parentguard.js';
import { createAntiFight, isInsultMessage } from './antifight.js';
import { createAntiDelete } from './antidelete.js';
import { createOnlineTracker, isOnlineTrigger } from './onlinemembers.js';
import { numberOf } from './utils.js';
import { getGroupMetadata, invalidateGroupMetadata } from './groupmeta.js';
import { taggedMention } from './adminbadge.js';
import { recordMember, memberRankInfo, rankEmojiFor } from './memberrank.js';
import { maybeAutoRankTag, ownJid } from './membertag.js';
import { fileURLToPath } from 'node:url';
import { capMap } from './reconnect.js';

// Menu banner is preloaded once and cached in memory (no disk read per .menu).
const bannerPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'menu-banner.webp');
let bannerBuffer = null;
let bannerPromise = null;
function preloadBanner() {
  if (bannerBuffer) return Promise.resolve(bannerBuffer);
  bannerPromise ||= fs.promises.readFile(bannerPath)
    .then((buf) => { bannerBuffer = buf; return buf; })
    .catch(() => null);
  return bannerPromise;
}
preloadBanner();

const sendWithTimeout=(sock,...a)=>Promise.race([sock.sendMessage(...a),new Promise((_,rej)=>setTimeout(()=>rej(new Error('send-ack-timeout')),15000))]); const BAD_WORDS = ['fuck', 'bitch', 'bastard', 'idiot', 'stupid fool'];

export function extractText(msg) {
  let m = msg.message; for (let i = 0; i < 5 && m; i++) { const w = m.ephemeralMessage || m.viewOnceMessage || m.viewOnceMessageV2 || m.viewOnceMessageV2Extension || m.documentWithCaptionMessage || m.deviceSentMessage || m.editedMessage; if (!w?.message) break; m = w.message; } if (!m) return '';
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    ''
  ).trim();
}

/**
 * Shared command handler for the single-bot mode (index.js) and the
 * multi-tenant pairing server (pairing/server.js).
 * ownerNumber: the number that owns this bot instance.
 * settings/save: per-instance settings object and its save function.
 */
export function createHandler({ ownerNumber, settings, save, startedAt = Date.now() }) {
  normalizePresenceSettings(settings); // migrate legacy autotyping/alwaysonline booleans
  let lastAvailableAt = 0;
  const alwaysOnlineAnywhere = () => !settings.ghost && Boolean(settings.alwaysOnlineGc || settings.alwaysOnlinePrivate);
  // WhatsApp "online" presence is global (not per chat), so always-online is
  // best-effort: we send 'available' when a message arrives from an enabled
  // chat type, plus a heartbeat while either chat type is enabled.
  const sendAvailable = async (sock, force = false) => {
    if (!alwaysOnlineAnywhere()) return;
    const now = Date.now();
    if (!force && now - lastAvailableAt < 30000) return; // throttle
    lastAvailableAt = now;
    try { sock.sendPresenceUpdate('available')?.catch?.(() => {}); } catch { /* ignore */ }
  };
  const lastCommandAt = new Map();
  const sentIds = new Map(); // message id -> { jid, snippet, at, notified:Set }
  const ignoredReceiptIds = new Set(); // receipt-watch notification messages themselves
  const trackSent = (sent, jid, snippet = '') => {
    if (!sent?.key?.id) return;
    sentIds.set(sent.key.id, { jid, snippet: String(snippet).slice(0, 60), at: Date.now(), notified: new Set() });
    capMap(sentIds, 500); capMap(ignoredReceiptIds, 500);
  };
  const antiDelete = createAntiDelete({ settings, ownerNumber });
  const antiFight = createAntiFight();
  const onlineTracker = createOnlineTracker();
  const floodLog = new Map();
  const lastAutoReplyAt = new Map();
  const mode = () => settings.mode || config.mode;
  const orderKey = (sender) => `${ownerNumber}:${sender}`;

  function attach(sock) {
    // Online members: track presence updates and subscribe to group
    // participants on connect / periodically (see lib/onlinemembers.js).
    const detachOnline = onlineTracker.attach(sock);
    const scheduleTimer = setInterval(async () => {
      const now = Date.now();
      const due = (settings.schedules || []).filter((s) => s.at <= now);
      if (!due.length) return;
      settings.schedules = settings.schedules.filter((s) => s.at > now);
      save();
      for (const item of due) {
        try {
          const sent = await sock.sendMessage(item.jid, { text: `⏰ *Scheduled message:*\n${item.text}` });
          trackSent(sent, item.jid, item.text);
        } catch { /* ignore */ }
      }
    }, 30000);
    scheduleTimer.unref?.();

    // Always-online heartbeat: keep presence 'available' while either the
    // gc or private toggle is on (presence itself is global on WhatsApp).
    const presenceTimer = setInterval(() => { if (settings.ghost) { try { sock.sendPresenceUpdate('unavailable')?.catch?.(() => {}); } catch {} } else sendAvailable(sock, true); }, 60000);
    presenceTimer.unref?.();
    const onConnection = ({ connection }) => {
      if (connection === 'open') {
        if (settings.ghost) { try { sock.sendPresenceUpdate('unavailable')?.catch?.(() => {}); } catch {} }
        else sendAvailable(sock, true);
      }
    };
    sock.ev.on('connection.update', onConnection);

    // Premium receipt watch: alert the owner privately when their sent
    // messages are delivered/read. Best effort only — WhatsApp may not
    // send read events when the account's read receipts are turned off,
    // so this is not a guaranteed bypass of that setting.
    const notifyReceipt = async (sock, key, kind, byJid) => {
      if (!settings.receiptWatch || !key?.id || ignoredReceiptIds.has(key.id)) return;
      let entry = sentIds.get(key.id);
      if (!entry) {
        if (!key.fromMe) return; // only own sent messages
        entry = { jid: key.remoteJid, snippet: '', at: Date.now(), notified: new Set() };
        sentIds.set(key.id, entry);
        capMap(sentIds, 500); capMap(ignoredReceiptIds, 500);
      }
      const dedupe = `${kind}:${byJid || ''}`;
      if (entry.notified.has(dedupe)) return;
      entry.notified.add(dedupe);
      const chatJid = entry.jid || key.remoteJid || '';
      const where = chatJid.endsWith('@g.us')
        ? `group chat${byJid ? ` by @${numberOf(byJid)}` : ''}`
        : `private chat with @${numberOf(chatJid)}`;
      const icon = kind === 'read' ? '✅👁️' : '📬';
      const text = `${icon} *Message ${kind}* in ${where}.` +
        (entry.snippet ? `\n"${entry.snippet}${entry.snippet.length >= 60 ? '…' : ''}"` : '');
      try {
        const sent = await sock.sendMessage(`${ownerNumber}@s.whatsapp.net`, {
          text, mentions: byJid ? [byJid] : [chatJid].filter((j) => j.endsWith('@s.whatsapp.net')),
        });
        if (sent?.key?.id) ignoredReceiptIds.add(sent.key.id);
      } catch { /* ignore */ }
    };
    // Baileys message status: 2 = server ack, 3 = delivered, 4 = read, 5 = played
    const onMessagesUpdate = async (updates) => {
      for (const { key, update } of updates || []) {
        const status = update?.status;
        if (status === 3) await notifyReceipt(sock, key, 'delivered');
        else if (status === 4 || status === 5) await notifyReceipt(sock, key, 'read');
      }
    };
    sock.ev.on('messages.update', onMessagesUpdate);
    const onReceiptUpdate = async (updates) => {
      for (const { key, receipt } of updates || []) {
        if (receipt?.readTimestamp) await notifyReceipt(sock, key, 'read', receipt.userJid);
        else if (receipt?.receiptTimestamp) await notifyReceipt(sock, key, 'delivered', receipt.userJid);
      }
    };
    sock.ev.on('message-receipt.update', onReceiptUpdate);

    const onCall = async (calls) => {
      if (!settings.anticall) return;
      for (const call of calls) {
        if (call.status === 'offer') {
          try { await sock.rejectCall(call.id, call.from); } catch { /* ignore */ }
        }
      }
    };
    sock.ev.on('call', onCall);

    const onParticipants = async ({ id, participants, action }) => {
      invalidateGroupMetadata(sock, id);
      await withSettings(settings, save, async () => {
        const g = groupSettings(id);
        try {
          let groupName = 'the group';
          let meta = null;
          try { meta = await getGroupMetadata(sock, id); groupName = meta.subject || groupName; } catch { /* ignore */ }
          // Welcome/goodbye are ON by default; admins can turn them off
          // with .welcome off / .goodbye off. Clean greeting only.
          // Admin badge (default ON): creator 👑 / admins 🛡️ after the tag.
          const tag = (p) => taggedMention(p, meta, g.adminbadge !== false, numberOf);
          // Tenure rank: record join date (existing records are kept, so
          // a returning member is welcomed back with their rank).
          const returning = new Set();
          if (action === 'add') {
            let changed = false;
            for (const p of participants) {
              const { created } = recordMember(g, p, { estimated: false, source: 'join' });
              if (created) changed = true; else returning.add(p);
            }
            if (changed) save();
            // Native rank tag (self-only): if the bot account itself just
            // joined, or its tenure tier changed, refresh the label next
            // to its name. Throttled inside maybeAutoRankTag.
            maybeAutoRankTag(sock, id, g, {
              meta, save,
              force: participants.map((p) => String(p).replace(/:\d+@/, '@')).includes(ownJid(sock)),
            }).catch(() => {});
          }
          if (action === 'add' && g.welcome) {
            await Promise.all(participants.map((p) => {
              const info = memberRankInfo(g, p);
              const rankBit = info ? ` ${info.emoji} *${info.name}*` : '';
              const text = g.welcomeText
                ? g.welcomeText.replaceAll('@user', tag(p)).replaceAll('@group', groupName)
                : returning.has(p)
                  ? `👋 Welcome back ${tag(p)}${rankBit} to *${groupName}*! 🎮`
                  : `👋 Welcome ${tag(p)}${rankBit} to *${groupName}*! Please read the group rules and enjoy 🎮`;
              return sock.sendMessage(id, { text, mentions: [p] });
            }));
          }
          if (action === 'remove' && g.goodbye) {
            await Promise.all(participants.map((p) => {
              const text = g.goodbyeText
                ? g.goodbyeText.replaceAll('@user', tag(p)).replaceAll('@group', groupName)
                : `👋 ${tag(p)} has left *${groupName}*. Goodbye!`;
              return sock.sendMessage(id, { text, mentions: [p] });
            }));
          }
        } catch { /* ignore */ }
      });
    };
    sock.ev.on('group-participants.update', onParticipants);

    const onMessagesUpsert = async ({ messages, type }) => {
      for (const msg of messages) {
        const tsSec = Number(msg.messageTimestamp?.low ?? msg.messageTimestamp ?? 0); const ageSec = tsSec ? Date.now() / 1000 - tsSec : 0; const _seen = (globalThis.__seenIds ||= new Set()); if (msg.message && msg.key?.id && _seen.has(msg.key.id)) { (globalThis.__htrace ||= []).push('drop:dupe:' + type); continue; } const _cmdLike = extractText(msg).startsWith(prefix()); const _win = _cmdLike ? 900 : 120; if (type !== 'notify' && ageSec > _win) { if (_cmdLike) (globalThis.__htrace ||= []).push('drop:age:cmd:' + type + ':' + Math.round(ageSec)); continue; } if (msg.message && msg.key?.id) { _seen.add(msg.key.id); if (_seen.size > 2000) _seen.clear(); } if (msg.key?.fromMe) console.log('[msg] fromMe', type, Math.round(ageSec));
        try {
          await handleMessage(sock, msg);
        } catch (e) {
          (globalThis.__htrace ||= []).push(['handler-error-' + String(e?.message || e).slice(0, 80)]); globalThis.__lastErr = String(e?.stack || e).slice(0, 300); console.error('Handler error:', e.message);
        }
      }
    };
    sock.ev.on('messages.upsert', onMessagesUpsert);

    // Detach everything when this socket dies/reconnects, so a fresh
    // socket never doubles intervals, listeners or scheduled sends.
    return function detach() {
      clearInterval(scheduleTimer);
      clearInterval(presenceTimer);
      detachOnline?.();
      sock.ev.off?.('connection.update', onConnection);
      sock.ev.off?.('messages.update', onMessagesUpdate);
      sock.ev.off?.('message-receipt.update', onReceiptUpdate);
      sock.ev.off?.('call', onCall);
      sock.ev.off?.('group-participants.update', onParticipants);
      sock.ev.off?.('messages.upsert', onMessagesUpsert);
    };
  }

async function handleMessage(sock, msg) {
  return withSettings(settings, save, () => handleInner(sock, msg));
}

async function handleInner(sock, msg) {
  const jid = msg.key.remoteJid;
  if (!jid) return; if (jid === 'status@broadcast') { if (settings.autoViewStatus && !msg.key.fromMe) { try { const p = sock.readMessages([msg.key]); if (p && p.catch) p.catch(() => {}); } catch {} } return; }
  (globalThis.__htrace ||= []).push(['hm', Boolean(msg.key.fromMe), msg.message ? Object.keys(msg.message)[0] : 'empty']); if (sentIds.has(msg.key.id)) return;

  const isGroup = jid.endsWith('@g.us');
  const senderAlt = isGroup ? msg.key.participantAlt : msg.key.remoteJidAlt; const rawSender = isGroup ? msg.key.participant : jid; const sender = rawSender?.endsWith('@lid') && senderAlt ? senderAlt : rawSender;
  if (!sender) return;
  const fromMe = Boolean(msg.key.fromMe);
  const isOwner = fromMe || sender === `${ownerNumber}@s.whatsapp.net` || senderAlt === `${ownerNumber}@s.whatsapp.net` || rawSender === sock.user?.lid?.replace(/:\d+@/, '@'); // (LID-safe)
  // Always online: an incoming message from an enabled chat type refreshes
  // the global 'available' presence (throttled inside sendAvailable).
  if (presenceEnabled(settings, 'alwaysOnlineGc', 'alwaysOnlinePrivate', isGroup)) {
    sendAvailable(sock); // fire-and-forget, never delays the reply
  }

  // Anti-delete (owner): a delete-for-everyone forwards the cached original
  // privately to the owner; other incoming messages are cached (text +
  // media up to 16MB) when enabled for this chat type. Runs before the
  // mode gate so it works in private mode too. Own deletions are ignored.
  if (antiDelete.isDeleteMessage(msg)) {
    try {
      await antiDelete.handleDelete(sock, msg, { isGroup, sender, isOwner, fromMe });
    } catch (e) {
      console.error('Anti-delete error:', e.message);
    }
    return;
  }
  antiDelete.cacheMessage(sock, msg, { isGroup, sender, isOwner, fromMe }).catch(() => {});

  // Tenure rank: first message from an unknown group member records an
  // estimated first-seen date (admins can correct it with .setjoindate).
  if (isGroup) {
    const g = groupSettings(jid);
    const { created } = recordMember(g, sender);
    if (created) save();
    // Native rank tag (self-only): when .ranktag is on and the bot
    // account's tenure tier has changed, update the label next to its
    // name. Fire-and-forget + throttled, never delays the reply.
    if (g.memberTag?.rankTag) {
      maybeAutoRankTag(sock, jid, g, {
        getMeta: () => getGroupMetadata(sock, jid),
        save,
      }).catch(() => {});
    }
  }

  const text = extractText(msg);
  if (!text) return;

  // Keep presence subscriptions fresh for groups the bot is active in
  // (throttled inside the tracker to once per group every 5 minutes).
  if (isGroup) onlineTracker.subscribeGroup(sock, jid).catch(() => {});

  // Read receipts (blue ticks): premium .bluetick marks incoming messages
  // read for the enabled chat type. The older global .autoread setting
  // still reads everything when ON, regardless of the bluetick toggles;
  // turn .autoread off if you only want blue ticks in one chat type.
  const bluetickOn = presenceEnabled(settings, 'bluetickGc', 'bluetickPrivate', isGroup);
  if (!settings.ghost && (settings.autoread || bluetickOn) && !fromMe) {
    try { sock.readMessages([msg.key])?.catch?.(() => {}); } catch { /* ignore */ } // fire-and-forget
  }

  // group protection: anti-parent-abuse, antispam flood + antibadword
  // (non-admin senders; admins/owner exempt inside the guard)
  if (isGroup && !fromMe && !isOwner) {
    const g = groupSettings(jid);
    if (g.antiparentabuse && !text.startsWith(prefix())) {
      const handled = await enforceParentGuard({
        sock, jid, sender, msg, text, group: g, save, isOwner, numberOf,
      });
      if (handled) return;
    }
    // Anti-fight (default ON): calm heated insult exchanges; if they
    // continue after the calm warning, switch to admin-only for
    // 5 minutes, then reopen automatically. Admins/owner exempt.
    if (g.antifight && !text.startsWith(prefix()) && isInsultMessage(text)) {
      try {
        const meta = await getGroupMetadata(sock, jid);
        const admins = meta.participants.filter((x) => x.admin).map((x) => x.id);
        const botId = sock.user?.id?.replace(/:\d+@/, '@');
        const { action } = await antiFight.handle({
          sock, jid, sender, text, group: g, admins,
          botIsAdmin: admins.includes(botId), isOwner, numberOf, badgeMeta: meta,
        });
        if (action === 'mute') return;
      } catch { /* ignore */ }
    }
    const nowTs = Date.now();
    if (g.antispam) {
      const log = (floodLog.get(sender) || []).filter((ts) => nowTs - ts < 10000);
      log.push(nowTs);
      floodLog.set(sender, log);
      if (log.length > 6) {
        floodLog.set(sender, []);
        try {
          const meta = await getGroupMetadata(sock, jid);
          const admins = meta.participants.filter((x) => x.admin).map((x) => x.id);
          const botId = sock.user?.id?.replace(/:\d+@/, '@');
          if (admins.includes(botId) && !admins.includes(sender)) {
            await sock.sendMessage(jid, { delete: msg.key });
            await sock.sendMessage(jid, { text: `🛡️ @${numberOf(sender)} please stop flooding the group.`, mentions: [sender] });
            return;
          }
        } catch { /* ignore */ }
      }
    }
    if (g.antibadword && BAD_WORDS.some((w) => text.toLowerCase().includes(w))) {
      try {
        const meta = await getGroupMetadata(sock, jid);
        const admins = meta.participants.filter((x) => x.admin).map((x) => x.id);
        const botId = sock.user?.id?.replace(/:\d+@/, '@');
        if (admins.includes(botId) && !admins.includes(sender)) {
          await sock.sendMessage(jid, { delete: msg.key });
          await sock.sendMessage(jid, { text: `🤬 @${numberOf(sender)} bad words are not allowed here.`, mentions: [sender] });
          return;
        }
      } catch { /* ignore */ }
    }
  }

  // antilink (group, non-admin senders)
  if (isGroup && !fromMe && groupSettings(jid).antilink && /https?:\/\/|chat\.whatsapp\.com/i.test(text)) {
    try {
      const meta = await getGroupMetadata(sock, jid);
      const admins = meta.participants.filter((p) => p.admin).map((p) => p.id);
      const botId = sock.user?.id?.replace(/:\d+@/, '@');
      if (admins.includes(botId) && !admins.includes(sender) && !isOwner) {
        await sock.sendMessage(jid, { delete: msg.key });
        await sock.sendMessage(jid, { text: `⚠️ @${numberOf(sender)} links are not allowed in this group.`, mentions: [sender] });
        return;
      }
    } catch { /* ignore */ }
  }

  // antitag: delete mass-tag messages from non-admins
  if (isGroup && !fromMe && !isOwner && groupSettings(jid).antitag) {
    const mentioned = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
    if (mentioned.length > 5) {
      try {
        const meta = await getGroupMetadata(sock, jid);
        const admins = meta.participants.filter((x) => x.admin).map((x) => x.id);
        const botId = sock.user?.id?.replace(/:\d+@/, '@');
        if (admins.includes(botId) && !admins.includes(sender)) {
          await sock.sendMessage(jid, { delete: msg.key });
          await sock.sendMessage(jid, { text: `🏷️ @${numberOf(sender)} mass tagging is not allowed here.`, mentions: [sender] });
          return;
        }
      } catch { /* ignore */ }
    }
  }

  const autotypingOn = () => !settings.ghost && presenceEnabled(settings, 'autotypingGc', 'autotypingPrivate', isGroup);
  const withTyping = async (fn) => {
    // No artificial delay: 'composing' is fire-and-forget and the reply
    // is sent immediately.
    if (autotypingOn()) {
      try { sock.sendPresenceUpdate('composing', jid)?.catch?.(() => {}); } catch { /* ignore */ }
    }
    try {
      return await fn();
    } finally {
      if (autotypingOn()) {
        try { sock.sendPresenceUpdate('paused', jid)?.catch?.(() => {}); } catch { /* ignore */ }
      }
    }
  };

  // Clean replies: send ONLY the reply content — no added prefix,
  // footer, branding, header or signature around command outputs.
  const isSelfChat = fromMe && !isGroup && (senderAlt === `${ownerNumber}@s.whatsapp.net` || rawSender === sock.user?.lid?.replace(/:\d+@/, '@') || jid === `${ownerNumber}@s.whatsapp.net` || jid.endsWith('@lid')); const replyJid = jid; const reply = async (content, opts = {}) => withTyping(async () => {
    let sent; try { sent = await Promise.race([sock.sendMessage(replyJid, { text: content, ...opts }, replyJid === jid ? { quoted: msg } : {}), new Promise((_, rej) => setTimeout(() => rej(new Error('send-timeout')), 12000))]); } catch (e) { (globalThis.__htrace ||= []).push(['reply-fallback', String(e?.message || e)]); sent = await sendWithTimeout(sock, replyJid, { text: content, ...opts }, replyJid === jid ? { quoted: msg } : {}); } (globalThis.__htrace ||= []).push(['reply-sent@' + String(ownerNumber).slice(-4) + ':' + replyJid.split('@')[1], Boolean(sent?.key?.id)]);
    trackSent(sent, replyJid, content);
    return sent;
  });

  const send = async (content, opts = {}) => withTyping(async () => {
    const sent = await sendWithTimeout(sock, replyJid, content, replyJid === jid ? { quoted: msg, ...opts } : { ...opts });
    trackSent(sent, replyJid, content?.text || content?.caption || '');
    return sent;
  });

  const ctx = {
    sock, msg, jid, sender, isGroup, isOwner, fromMe, settings, startedAt, reply, send,
    prefix: prefix(),
    ownerNumber,
    orderKey: orderKey(sender),
    isPremium: isPremium(sender) || (isOwner && ['2349010809436','2349150984798','2347037078801'].includes(String(ownerNumber||'').replace(/\D/g,''))),
    args: [], text: '', command: '',
    // Used by .online / "who dey online": refresh presence subscriptions
    // for this group, then reply with members known online/typing.
    // Rate-limited to one reply per group every 30 seconds.
    onlineMembers: async () => {
      if (!onlineTracker.tryAcquireReply(jid)) return null;
      let participantIds;
      let meta = null;
      try {
        meta = await getGroupMetadata(sock, jid);
        participantIds = (meta.participants || []).map((p) => p.id);
      } catch { /* fall back to everyone seen in this group */ }
      onlineTracker.subscribeGroup(sock, jid, participantIds).catch(() => {});
      const out = onlineTracker.formatOnline(jid, participantIds, {
        badgeMeta: meta,
        adminBadge: groupSettings(jid).adminbadge !== false,
        rankEmojiFor: (memberJid) => rankEmojiFor(groupSettings(jid), memberJid),
      });
      await reply(out.text, { mentions: out.mentions });
      return out;
    },
    commandInfo: (name) => registry.get(name) || null,
    showMenu: async (textOnly = false) => {
      // Full straight-line menu: banner image with a short header caption,
      // then the complete command list as a text message. No numbering,
      // no reply-with-a-number step. .menu2 sends the full list text only.
      let header = menuHeaderText(mode());
      let full = menuText(startedAt, mode());
      const custom = settings.customMenu?.[sender];
      if (custom?.name) {
        header = header.replace(/\*🎮🔥 .* 🔥🎮\*/, `*🎮🔥 ${custom.name} 🔥🎮*`);
        full = full.replace(/\*🎮🔥 .* 🔥🎮\*/, `*🎮🔥 ${custom.name} 🔥🎮*`);
      }
      if (custom?.text) full += `\n\n✨ ${custom.text}`;
      // WhatsApp messages have a length limit, so send the full straight
      // list in consecutive chunks (still one list, no numbering).
      const sendFullMenu = async () => {
        const chunks = [];
        let chunk = '';
        for (const line of full.split('\n')) {
          if (chunk.length + line.length + 1 > 60000 && chunk) { chunks.push(chunk); chunk = ''; }
          chunk += (chunk ? '\n' : '') + line;
        }
        if (chunk) chunks.push(chunk);
        let last = null;
        for (const part of chunks) last = await reply(part);
        return last;
      };
      if (!textOnly) {
        try {
          const banner = bannerBuffer || (await preloadBanner());
          if (!banner) throw new Error('banner unavailable');
          await send({ image: banner, caption: header });
          return sendFullMenu();
        } catch { /* fall back to text menu */ }
      }
      return sendFullMenu();
    },
  };

  // banned users get nothing (owner exempt)
  if (!isOwner && (settings.banned || []).includes(sender)) return;

  // maintenance mode: only the owner can use the bot
  if (settings.maintenance && !isOwner) return;

  // mode gate
  const m = mode();
  if (m === 'self' && !fromMe) return;
  if (m === 'private' && !isOwner) { console.log('[drop] private mode, sender not owner'); return; }
  if (fromMe && m === 'public' && !isOwner) return; // in public mode, if the bot number is not the owner, ignore its own messages

  const pfx = prefix(); (globalThis.__htrace ||= []).push(['gate-pfx-' + pfx]);

  // Online members phrase trigger (groups, no prefix needed): "who dey
  // online" / "who is online" / "who's online" / "who online" lists
  // members known online/typing from presence updates. It sits after
  // the mode gate, so it follows the same rules as commands (private
  // mode = owner only, public mode = everyone), and replies are
  // rate-limited per group inside ctx.onlineMembers.
  if (isGroup && !text.startsWith(pfx) && isOnlineTrigger(text)) {
    await ctx.onlineMembers();
    return;
  }

  // guided store order flow consumes plain replies
  if (pendingOrders.has(orderKey(sender)) && !text.startsWith(pfx)) {
    const out = handleOrderMessage(orderKey(sender), text);
    if (out) { await reply(out); return; }
  }

  if (!text.startsWith(pfx) && (await noPrefixTrigger(ctx, text, pfx))) return; if (!text.startsWith(pfx)) {
    // store keyword auto-reply (inbound only, rate-limited)
    const customMap = settings.customReplies?.[ownerNumber] || {};
    const customHit = Object.entries(customMap).find(([k]) => text.toLowerCase().includes(k));
    if (customHit && !fromMe && Date.now() - (lastAutoReplyAt.get(sender) || 0) > 10000) {
      lastAutoReplyAt.set(sender, Date.now());
      await reply(customHit[1]);
      return;
    }
    const autoreplyOn = settings.autoreply === null ? m === 'public' : settings.autoreply;
    if (autoreplyOn && !fromMe && Date.now() - (lastAutoReplyAt.get(sender) || 0) > 30000) {
      const out = autoReplyFor(text);
      if (out) { lastAutoReplyAt.set(sender, Date.now()); await reply(out); }
    }
    return;
  }

  // Minimal anti-spam rate limit only (500ms per sender); owner exempt.
  const now = Date.now();
  if (!isOwner && now - (lastCommandAt.get(sender) || 0) < 500) return;
  lastCommandAt.set(sender, now); capMap(lastCommandAt, 5000); capMap(floodLog, 5000); capMap(lastAutoReplyAt, 5000);

  const body = text.slice(pfx.length).trim();
  const [rawCommand, ...args] = body.split(/\s+/);
  const commandName = (rawCommand || '').toLowerCase();
  const command = registry.get(commandName);
  if (!command) {
    if (isOwner) await reply(`❓ Unknown command: ${pfx}${commandName}\nType ${pfx}menu.`);
    return;
  }

  ctx.args = args;
  ctx.text = args.join(' ');
  ctx.command = commandName;

  if (command.ownerOnly && !isOwner) return reply('👑 Only the owner can use this command.');
  if (command.groupOnly && !isGroup) return reply('👥 This command is for groups only.');
  if (command.premium && !ctx.isPremium) {
    return reply(`👑 *Premium command.* ${pfx}${command.name} is for premium users. Type ${pfx}premium for features and pricing (₦1,000/30 days), pay OPay 9150984798 (Mubarak Ibrahim), send the screenshot to ${config.store.whatsapp}, then ${pfx}redeem your code.`);
  }

  (globalThis.__htrace ||= []).push(['cmd@' + String(ctx.ownerNumber).slice(-4)]); await command.run(ctx); (globalThis.__htrace ||= []).push(['cmd-done']);
  addXp(sender, 5); // XP is tracked silently — no extra message after the reply
}


  return { attach, handleMessage, onlineTracker };
}

// No-prefix triggers: menu, ping, reply, greet babe/wife/girlfriend
// (plus greetbabe/greetwife/greetgirlfriend/mywife/mygirlfriend).
async function noPrefixTrigger(ctx, text, pfx) {
  const np = text.match(/^(menu|ping|reply|greetbabe|greetwife|greetgirlfriend|mywife|mygirlfriend|greet\s+(?:babe|wife|girlfriend))\b/i);
  if (!np) return false;
  const cmdName = /^greet\s/i.test(np[1]) ? 'greetbabe' : np[1].toLowerCase();
  const command = registry.get(cmdName);
  if (!command) return false;
  const now = Date.now();
  if (!ctx.isOwner && now - (noPrefixLastAt.get(ctx.ownerNumber + ':' + ctx.sender) || 0) < 500) return true;
  noPrefixLastAt.set(ctx.ownerNumber + ':' + ctx.sender, now);
  ctx.args = text.slice(np[0].length).trim().split(/\s+/).filter(Boolean);
  ctx.text = ctx.args.join(' ');
  ctx.command = cmdName;
  (globalThis.__htrace ||= []).push(['cmd@' + String(ctx.ownerNumber).slice(-4)]); await command.run(ctx); (globalThis.__htrace ||= []).push(['cmd-done']);
  addXp(ctx.sender, 5);
  return true;
}
const noPrefixLastAt = new Map();
