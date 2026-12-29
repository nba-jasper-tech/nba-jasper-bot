// Nigerian local format (0901...) is not a WhatsApp JID; normalise it.
function normalizeNumber(raw) {
  let n = String(raw || '').replace(/\D/g, '');
  if (n.startsWith('00')) n = n.slice(2);
  if (/^0\d{10}$/.test(n)) n = `234${n.slice(1)}`;
  else if (/^2340\d{10}$/.test(n)) n = `234${n.slice(4)}`;
  return n;
}

export const config = {
  botName: process.env.BOT_NAME || 'NBA JASPER BOT',
  ownerName: process.env.OWNER_NAME || 'NBA',
  ownerNumber: normalizeNumber(process.env.OWNER_NUMBER || '2349010809436'),
  prefix: process.env.PREFIX || '.',
  mode: (process.env.MODE || 'private').toLowerCase(), // private | self | public
  pairingNumber: normalizeNumber(process.env.PAIRING_NUMBER || ''),
  channelLink: process.env.CHANNEL_LINK || 'https://whatsapp.com/channel/0029VbEYnaC7z4kcIICsxl40', pairingLink: process.env.PAIRING_LINK || 'https://nba-jasper-bot-production.up.railway.app/', secondaryPairingLink: 'https://nba-jasper-pairing.apps.bot-hosting.cloud/',
  openaiKey: process.env.OPENAI_API_KEY || '',
  openaiModel: process.env.OPENAI_MODEL || 'gpt-4o-mini',
  // WhatsApp linked-device identity shown in Linked devices.
  // Default: Safari (Mac). Override with BROWSER_OS/BROWSER_NAME/BROWSER_VERSION.
  browserIdentity: [
    process.env.BROWSER_OS || 'Mac OS',
    process.env.BROWSER_NAME || 'Safari',
    process.env.BROWSER_VERSION || '14.4.1', // canonical Baileys Browsers.macOS tuple
  ],

  store: {
    name: 'NBA JASPER TECH STORE',
    whatsapp: '0901 080 9436',
    whatsappLink: 'https://wa.me/2349010809436',
    website: 'https://nba-jasper-tech-store.neocities.org/',
    tiktok: '@nba_jasper',
    email: 'nbajasper74@gmail.com',
  },

  payments: {
    general: [
      { bank: 'OPay', number: '9150984798', name: 'Mubarak Ibrahim' },
      { bank: 'PalmPay', number: '9010809436', name: 'Mubarak Ibrahim' },
      { bank: 'Moniepoint', number: '9010809436', name: 'Mubarak Ibrahim' },
    ],
    data: { bank: 'Moniepoint', number: '6999597546', name: 'Honor world(Mub)' },
  },
};

export const ownerJid = () => `${config.ownerNumber}@s.whatsapp.net`;
