import { config } from '../config.js';
import { loadSettings, saveSettings, isPremium } from '../lib/settings.js';
import { fetchJson, fetchBuffer, pick } from '../lib/utils.js';
import { getSharp, sharpError, textStickerBuffer } from '../lib/media.js';
import { presenceToggle, setGhost } from '../lib/presence.js';
import { numberOf } from '../lib/utils.js';

const cmd = (name, aliases, desc, run, opts = {}) => ({ name, aliases, category: 'PREMIUM', desc, run, ...opts });
const premiumOnly = { premium: true };

export const premiumText = () => `👑 *NBA JASPER BOT PREMIUM* 🔥
Features other bots cannot match:

🎨 Unlimited AI images (.imagine) + HD logo maker (.logo)
🖼️ Background remover (.removebg) · Anime style (.toanime) · OCR text reader (.ocr)
🤖 Pro AI assistant (.aipro) · Free Fire coach plan (.ffcoach)
💬 Business auto-replies with your own keywords (.setreply)
⏰ Scheduled messages (.schedule) · Custom menu name/text (.custommenu)
🔖 Price alerts (.pricealert)
✨ Premium sticker styles (.premiumsticker) · Multi-voice TTS (.voice)
✅ Blue tick read receipts (.bluetick gc/private on/off) — senders see blue ticks, separately for group and private chats
👻 Ghost mode (.ghost on/off) — read without blue ticks, never show online, no typing\n👁️ Receipt watch (.receiptwatch on/off) — get a private alert when your message is delivered/read (best effort: WhatsApp may not send read events if read receipts are off, so it is not guaranteed)

💰 *Pricing*
• 30 days — *₦1,000*
• 90 days — *₦2,500*
• Lifetime — *₦7,500*

💳 Pay to OPay: *9150984798*
Name: *Mubarak Ibrahim*
📸 Send your payment screenshot to the owner on WhatsApp ${config.store.whatsapp}, and you will receive a one-time activation code.
Activate here with: .redeem <code>`;

async function quotedBuffer(ctx) {
  const quoted = ctx.msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
  const mediaMsg = quoted?.imageMessage || quoted?.stickerMessage || ctx.msg.message?.imageMessage;
  if (!mediaMsg) return null;
  try {
    const { downloadMediaMessage } = await import('@whiskeysockets/baileys');
    return await downloadMediaMessage({ key: ctx.msg.key, message: quoted || ctx.msg.message }, 'buffer', {});
  } catch { return null; }
}

export default [
  cmd('premium', ['prem', 'buypremium', 'gopremium'], 'Premium features, pricing and payment', async (ctx) => {
    const status = ctx.isOwner || isPremium(ctx.sender) ? '\n\n✅ You already have premium access.' : '';
    return ctx.reply(premiumText() + status);
  }),
  cmd('bluetick', ['autoreadblue', 'readreceipts'], 'Blue tick read receipts on/off for group/private chat (premium)', presenceToggle({ command: 'bluetick', gcKey: 'bluetickGc', privateKey: 'bluetickPrivate', label: 'Blue tick', emoji: '✅' }), premiumOnly),
  cmd('ghost', ['ghostmode'], 'Ghost mode on/off/status: no blue ticks, never show online, no typing (premium)', async (ctx) => {
    // Premium only: paired-instance owner alone is not enough; need real
    // premium expiry (bot owner NBA always allowed).
    if (!(isPremium(ctx.sender) || numberOf(ctx.sender) === config.ownerNumber)) {
      return ctx.reply('👻 *Ghost mode is a premium feature.*\nRead without blue ticks, never show online, no typing.\n\n' + premiumText());
    }
    const v = (ctx.args[0] || 'status').toLowerCase();
    if (!['on','off','status'].includes(v)) return ctx.reply('Usage: .ghost on · .ghost off · .ghost status');
    if (v !== 'status') {
      setGhost(ctx.settings, v === 'on');
      saveSettings();
      try { ctx.sock?.sendPresenceUpdate?.(v === 'on' ? 'unavailable' : 'available')?.catch?.(() => {}); } catch {}
    }
    return ctx.reply(ctx.settings.ghost
      ? '👻 *Ghost mode ON*\nRead messages without blue ticks, never show online, no typing indicator.\nUse .ghost off to restore your previous settings.'
      : '👻 *Ghost mode OFF*\nYour previous read/online/typing settings are restored.\nUse .ghost on to disappear.');
  }, premiumOnly),
  cmd('receiptwatch', ['watchreceipts', 'seenwatch'], 'Alert owner when messages are delivered/read (premium, best effort)', async (ctx) => {
    const v = (ctx.args[0] || '').toLowerCase();
    if (v === 'on') ctx.settings.receiptWatch = true;
    else if (v === 'off') ctx.settings.receiptWatch = false;
    else return ctx.reply(`👁️ Receipt watch is *${ctx.settings.receiptWatch ? 'ON' : 'OFF'}*. Use .receiptwatch on/off\nNote: best effort only — WhatsApp may not send read events when read receipts are off, so alerts are not guaranteed.`);
    saveSettings();
    return ctx.reply(`👁️ Receipt watch is now *${ctx.settings.receiptWatch ? 'ON' : 'OFF'}*.${ctx.settings.receiptWatch ? '\nYou will get a private alert here when your messages are delivered/read. Best effort only: WhatsApp may not send read events when read receipts are off, so it is not guaranteed.' : ''}`);
  }, premiumOnly),
  cmd('redeem', ['activate'], 'Redeem a premium activation code', async (ctx) => {
    const code = (ctx.args[0] || '').toUpperCase();
    if (!code) return ctx.reply('Usage: .redeem NBA-XXXX-XXXX');
    const s = loadSettings();
    const entry = s.premiumCodes[code];
    if (!entry) return ctx.reply('❌ That code is not valid or has already been used. Check it and try again.');
    delete s.premiumCodes[code];
    const base = Math.max(Date.now(), s.premium[ctx.sender] || 0);
    s.premium[ctx.sender] = base + entry.days * 86400000;
    saveSettings();
    const until = entry.days >= 36500 ? 'lifetime 👑' : `until ${new Date(s.premium[ctx.sender]).toDateString()}`;
    return ctx.reply(`🎉 *Premium activated!* You now have premium ${until}.\nTry .imagine, .logo, .ffcoach and .setreply.`);
  }),
  cmd('removebg', ['nobg'], 'Remove image background (premium)', async (ctx) => {
    const buffer = await quotedBuffer(ctx);
    if (!buffer) return ctx.reply('🖼️ Reply to an image with .removebg');
    const key = process.env.REMOVE_BG_API_KEY;
    if (!key) {
      return ctx.reply('🖼️ Background removal needs a remove.bg API key. Owner: get a free key at remove.bg, put REMOVE_BG_API_KEY in .env, and restart the bot.');
    }
    try {
      const form = new FormData();
      form.append('image_file', new Blob([buffer]), 'image.png');
      form.append('size', 'auto');
      const res = await fetch('https://api.remove.bg/v1.0/removebg', {
        method: 'POST', headers: { 'X-Api-Key': key }, body: form,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const image = Buffer.from(await res.arrayBuffer());
      return ctx.send({ image, caption: '✨ Background removed' });
    } catch { return ctx.reply('⚠️ Background removal failed. Check the API key/credits and try again.'); }
  }, premiumOnly),
  cmd('toanime', ['animefy'], 'Anime-style image (premium)', async (ctx) => {
    const prompt = ctx.text || 'anime esports legend portrait, neon lights, ultra detailed';
    try {
      const seed = Math.floor(Math.random() * 1000000);
      const url = `https://image.pollinations.ai/prompt/${encodeURIComponent('anime style, ' + prompt)}?width=1024&height=1024&seed=${seed}&nologo=true`;
      const image = await fetchBuffer(url, {}, 60000);
      if (image.length < 1000) throw new Error('empty');
      return ctx.send({ image, caption: '🌸 Anime style' });
    } catch { return ctx.reply('🌸 The anime service is busy right now. Try again in a minute.'); }
  }, premiumOnly),
  cmd('ocr', ['readtext'], 'Read text from an image (premium)', async (ctx) => {
    const buffer = await quotedBuffer(ctx);
    if (!buffer) return ctx.reply('📷 Reply to an image with .ocr');
    try {
      const form = new URLSearchParams();
      form.append('apikey', process.env.OCR_SPACE_API_KEY || 'helloworld');
      form.append('base64Image', `data:image/png;base64,${buffer.toString('base64')}`);
      const res = await fetch('https://api.ocr.space/parse/image', { method: 'POST', body: form });
      const data = await res.json();
      const text = data?.ParsedResults?.[0]?.ParsedText?.trim();
      if (!text) throw new Error('empty');
      return ctx.reply(`📷 *Text found:*\n${text.slice(0, 3000)}`);
    } catch { return ctx.reply('📷 I could not read text from that image. Try a clearer picture.'); }
  }, premiumOnly),
  cmd('aipro', ['proai'], 'Pro AI assistant, longer answers (premium)', async (ctx) => {
    if (!ctx.text) return ctx.reply('Usage: .aipro Write a business plan for a gaming store');
    try {
      if (config.openaiKey) {
        const data = await fetchJson('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${config.openaiKey}` },
          body: JSON.stringify({
            model: config.openaiModel,
            messages: [
              { role: 'system', content: 'You are NBA JASPER BOT Pro, an expert assistant. Give detailed, structured, helpful answers in plain English.' },
              { role: 'user', content: ctx.text },
            ],
          }),
        }, 45000);
        return ctx.reply(`🤖👑 ${data.choices?.[0]?.message?.content || 'No reply from AI.'}`);
      }
      const out = await fetchBuffer(`https://text.pollinations.ai/${encodeURIComponent(ctx.text)}`, {}, 45000);
      return ctx.reply(`🤖👑 ${out.toString('utf8').slice(0, 3500)}`);
    } catch { return ctx.reply('🤖 The Pro AI service is busy right now. Try again in a minute.'); }
  }, premiumOnly),
  cmd('setreply', ['addreply'], 'Set custom keyword auto-reply (premium)', async (ctx) => {
    const [keyword, ...rest] = ctx.text.split('|').map((s) => s.trim());
    const response = rest.join('|').trim();
    if (!keyword || !response) return ctx.reply('Usage: .setreply price | Our price list is on the website');
    const s = loadSettings();
    const ownerKey = ctx.ownerNumber || 'owner';
    s.customReplies[ownerKey] ||= {};
    s.customReplies[ownerKey][keyword.toLowerCase()] = response;
    saveSettings();
    return ctx.reply(`💬 Auto-reply saved: when someone says *${keyword}*, the bot replies with your message.`);
  }, premiumOnly),
  cmd('listreply', ['replies'], 'List custom auto-replies (premium)', async (ctx) => {
    const map = loadSettings().customReplies[ctx.ownerNumber || 'owner'] || {};
    const rows = Object.entries(map);
    return ctx.reply(rows.length
      ? `💬 *Custom Auto-Replies*\n${rows.map(([k, v]) => `• *${k}* → ${v}`).join('\n')}`
      : 'No custom replies yet. Add one: .setreply price | Our prices...');
  }, premiumOnly),
  cmd('delreply', [], 'Delete a custom auto-reply (premium)', async (ctx) => {
    const keyword = ctx.text.toLowerCase();
    const map = loadSettings().customReplies[ctx.ownerNumber || 'owner'] || {};
    if (!map[keyword]) return ctx.reply('That keyword was not found. See .listreply');
    delete map[keyword];
    saveSettings();
    return ctx.reply(`✅ Deleted auto-reply for *${keyword}*.`);
  }, premiumOnly),
  cmd('schedule', ['remind', 'later'], 'Schedule a message in this chat (premium)', async (ctx) => {
    const match = ctx.text.match(/^(\d+)\s*(m|min|h|hour|hours)\s+(.+)$/i);
    if (!match) return ctx.reply('Usage: .schedule 10m Training starts soon\n(.schedule 2h Your message)');
    const amount = parseInt(match[1], 10);
    const ms = /^h/i.test(match[2]) ? amount * 3600000 : amount * 60000;
    if (ms > 7 * 86400000) return ctx.reply('Maximum schedule is 7 days.');
    const s = loadSettings();
    s.schedules.push({ id: Date.now(), jid: ctx.jid, text: match[3], at: Date.now() + ms, by: ctx.sender });
    saveSettings();
    return ctx.reply(`⏰ Scheduled! I will send that message in ${amount}${/^h/i.test(match[2]) ? 'h' : 'm'}.`);
  }, premiumOnly),
  cmd('custommenu', ['menuname'], 'Custom menu name/text (premium)', async (ctx) => {
    const [name, ...rest] = ctx.text.split('|').map((s) => s.trim());
    if (!name) return ctx.reply('Usage: .custommenu MY BOT NAME | Welcome to my bot!');
    const s = loadSettings();
    s.customMenu[ctx.sender] = { name: name.slice(0, 40), text: rest.join('|').trim().slice(0, 120) };
    saveSettings();
    return ctx.reply(`🎨 Custom menu saved. Send .menu to see *${name}*.`);
  }, premiumOnly),
  cmd('save', ['vault'], 'Save a message to your vault', async (ctx) => {
    const quoted = ctx.msg.message?.extendedTextMessage?.contextInfo?.quotedMessage;
    const text = ctx.text || quoted?.conversation || quoted?.extendedTextMessage?.text || '';
    if (!text) return ctx.reply('Usage: .save Important note — or reply to a message with .save');
    const s = loadSettings();
    s.saved[ctx.sender] ||= [];
    s.saved[ctx.sender].push({ text, at: new Date().toISOString() });
    saveSettings();
    return ctx.reply(`🔖 Saved to your vault (${s.saved[ctx.sender].length} items). See .saved`); }, { category: 'GENERAL', premium: false }), cmd('saved', ['mysaved'], 'Show saved messages', async (ctx) => {
    const items = loadSettings().saved[ctx.sender] || [];
    return ctx.reply(items.length
      ? `🔖 *Saved Vault*\n${items.map((i, n) => `${n + 1}. ${i.text}`).join('\n')}\n\nDelete one: .delsaved 1`
      : 'Your vault is empty. Save with .save <text>'); }, { category: 'GENERAL', premium: false }), cmd('delsaved', [], 'Delete a saved message', async (ctx) => {
    const items = loadSettings().saved[ctx.sender] || [];
    const index = parseInt(ctx.args[0], 10) - 1;
    if (!(index >= 0 && index < items.length)) return ctx.reply('Usage: .delsaved 1');
    items.splice(index, 1);
    saveSettings();
    return ctx.reply('✅ Deleted from your vault.'); }, { category: 'GENERAL', premium: false }), cmd('ffcoach', ['coach', 'sensicoach'], 'Free Fire coaching plan (premium)', async (ctx) => {
    const detail = ctx.text || 'general player';
    const dpi = pick([480, 520, 560, 600]);
    return ctx.reply(`🎯 *Free Fire Coach Plan — ${detail}*

📱 Sensitivity starting point (tune to your phone):
• General: 95-100 · Red Dot: 90-95 · 2x: 85-90 · 4x: 80-85
• Sniper: 55-65 · Free Look: 70-80 · DPI suggestion: ${dpi}
⚠️ This is tuning to improve headshots — no headshot rate is guaranteed. Practice does the work.

🏋️ 7-day plan:
Day 1-2: Training ground drag shots, 20 minutes
Day 3-4: Lone wolf 1v1, focus first-shot accuracy
Day 5: Movement + gloo wall speed drills
Day 6: Ranked squad, callouts and positioning
Day 7: Review deaths, adjust sensitivity by 2-3 points only

🎮 Want it tuned for your exact phone and style? Sensitivity Setup ₦5,000 at ${config.store.name}: WhatsApp ${config.store.whatsapp}`);
  }, premiumOnly),
  cmd('pricealert', ['alert'], 'Set a price alert (premium)', async (ctx) => {
    const item = (ctx.args[0] || '').toLowerCase();
    const target = parseInt((ctx.args[1] || '').replace(/\D/g, ''), 10);
    if (!['data', 'diamond', 'diamonds', 'sensitivity'].includes(item) || !target) {
      return ctx.reply('Usage: .pricealert data 400\nItems: data, diamonds, sensitivity');
    }
    const s = loadSettings();
    s.priceAlerts.push({ jid: ctx.jid, item, target, by: ctx.sender });
    saveSettings();
    return ctx.reply(`🔔 Price alert set: I will watch *${item}* for ₦${target.toLocaleString()} or below and message this chat when store prices change. Current prices: .store`);
  }, premiumOnly),
  cmd('premiumsticker', ['psticker'], 'Premium sticker styles (premium)', async (ctx) => {
    if (!ctx.text) return ctx.reply('Usage: .premiumsticker BOOYAH KING');
    if (!(await getSharp())) return ctx.reply(sharpError);
    const sticker = await textStickerBuffer(ctx.text.toUpperCase(), { bg: '#b45309', fg: '#fef3c7' });
    return ctx.send({ sticker });
  }, premiumOnly),
  cmd('voice', ['voices'], 'Text to speech, many voices (premium)', async (ctx) => {
    const parts = ctx.text.split(/\s+/).filter(Boolean);
    let lang = 'en';
    if (/^[a-z]{2}$/i.test(parts[0] || '') && parts.length > 1) lang = parts.shift().toLowerCase();
    const text = parts.join(' ');
    if (!text) return ctx.reply('Usage: .voice Hello everyone\n.voice de Guten Morgen\nLanguages: en, de, fr, es, yo, ha, ig');
    try {
      const audio = await fetchBuffer(`https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=${lang}&q=${encodeURIComponent(text.slice(0, 200))}`);
      return ctx.send({ audio, mimetype: 'audio/mpeg', ptt: true });
    } catch { return ctx.reply('🔊 That voice is not available right now. Try another language code.'); }
  }, premiumOnly),
  cmd('tweak', ['sensitweak', 'ffsens'], 'Premium sensitivity tweak by phone', async (ctx) => { const NL = String.fromCharCode(10); const phone = ctx.args.join(' ').trim(); if (!phone) return ctx.reply(['🎯 *Sensitivity Tweak*', 'Which phone do you use?', 'Reply: *.tweak <phone>*', 'Example: *.tweak Tecno Spark 20* or *.tweak iPhone 12 120Hz*'].join(NL)); const p = phone.toLowerCase(); const tiers = [['Low-end', 192, 184], ['Budget', 186, 178], ['Mid-range', 180, 172], ['Upper-mid', 174, 166], ['Flagship', 168, 160], ['iPhone 60Hz', 175, 166], ['iPhone 120Hz', 164, 156]]; let pick = 2; if (/itel|pop [0-9]|go edition|2gb|3gb/.test(p)) pick = 0; else if (/spark|hot [0-9]|samsung a1|samsung a2|redmi [0-9]/.test(p)) pick = 1; else if (/camon|infinix note|redmi note|samsung a3|samsung a5/.test(p)) pick = 2; else if (/poco x|pixel [67]|samsung s2[12]|note 13 pro/.test(p)) pick = 3; else if (/rog|redmagic|poco f|pixel [89]|samsung s2[345]|oneplus|xiaomi 1[34]/.test(p)) pick = 4; if (/iphone/.test(p)) pick = /120|pro max|14 pro|15 pro|16 pro/.test(p) ? 6 : 5; const rows = tiers.map((t, i) => (i === pick ? '👉 ' : '• ') + t[0] + ': General ' + t[1] + ' · Red Dot ' + t[2]); return ctx.reply(['🎯 *Sensitivity Tweak — ' + phone + '*', 'Recommended tier: *' + tiers[pick][0] + '*', '', ...rows, '', 'Start with General ' + tiers[pick][1] + ' / Red Dot ' + tiers[pick][2] + ', then adjust ±3 to taste.', 'Full setup: Medium ₦2,000 · High ₦7,000 — type *.sensitivity*','*📱 INNER PHONE SETTINGS*','*iPhone:* Reduce Motion OFF (ON if motion hurts aim), Touch Accommodations ON shortest hold, AssistiveTouch pointer speed high, 3D/Haptic Touch Fast, Low Power OFF, Focus/DND ON gaming, brightness 70-90%, True Tone OFF, Night Shift OFF, ProMotion 120Hz Limit Frame Rate OFF','*Android:* animation scale 0.5x/off, touch sensitivity ON, Game Mode ON, refresh highest 90/120Hz, DPI/smallest width 411-480, touch sampling max, graphics Smooth FPS Ultra/Extreme, fire button 45-55%, battery saver OFF, heat: remove case/fan','*Sensitivity:* General 90-100 RedDot 85-95 2x 75-85 4x 65-75 Sniper 50-60 FreeLook 70-80','*Training:* 10 flicks + 10 drags, record hit %'].join(NL)); }, premiumOnly), cmd('autoviewstatus', ['autoview', 'viewstatus'], 'Auto-view WhatsApp statuses on/off', async (ctx) => { const NL = String.fromCharCode(10); const a = (ctx.args[0] || '').toLowerCase(); if (a !== 'on' && a !== 'off') return ctx.reply(['👀 *Auto View Status:* ' + (ctx.settings.autoViewStatus ? 'ON ✅' : 'OFF ❌'), 'Use *.autoviewstatus on* or *.autoviewstatus off*'].join(NL)); ctx.settings.autoViewStatus = a === 'on'; saveSettings(); return ctx.reply('👀 Auto View Status is now *' + a.toUpperCase() + '* ' + (a === 'on' ? '✅ New statuses will be viewed automatically.' : '❌')); }, { category: 'GENERAL', premium: false }), cmd('translatevoice', ['voicetranslate'], 'Voice translation (premium)', async (ctx) =>
    ctx.reply('🎙️ Voice translation is coming soon. For now: .translate for text and .voice for speech in many languages.')),
];
