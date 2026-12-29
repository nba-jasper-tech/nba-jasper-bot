import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { formatNaira } from './utils.js';

const file = path.join(process.cwd(), 'data', 'orders.json');
let orders = null;

function load() {
  if (orders) return orders;
  try { orders = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { orders = {}; }
  return orders;
}
function save() {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(load(), null, 2));
}

export const pendingOrders = new Map(); // sender -> { step, data }

export function rankPrice(stars, heroicDeal = false) {
  const n = Math.max(0, parseInt(stars, 10) || 0);
  if (heroicDeal) return 500;
  if (n >= 100) return n * 100;
  return n * 50;
}

const generalPay = () => config.payments.general.map((p) => `🏦 ${p.bank}: *${p.number}* (${p.name})`).join('\n');
const dataPay = () => `🏦 ${config.payments.data.bank}: *${config.payments.data.number}* (${config.payments.data.name})`;

export const orderMenu = () => `🛒 *NBA JASPER TECH STORE — Order*
Reply with a number:
1️⃣ Sensitivity Setup — Medium ₦2,000 / High ₦7,000
2️⃣ Rank Up Deal — ₦50/star
3️⃣ Diamond Top-Up by UID
4️⃣ Cheap Data
5️⃣ Gaming Gear / Power Bank
6️⃣ Website Creation — from ₦10,000

Type .cancelorder to cancel at any time.`;

const flows = {
  1: { name: 'Sensitivity Setup', steps: [['tier', '🎯 Sensitivity tier? Reply *Medium* (₦2,000) or *High* (₦7,000)'],
    ['phone', '📱 What phone do you use? (e.g. iPhone 11, Tecno Spark 20)'],
    ['ign', '🎮 Your Free Fire in-game name?'],
  ]},
  2: { name: 'Rank Up Deal', steps: [
    ['current', '🏆 Your current rank and stars? (e.g. Heroic 30 stars)'],
    ['target', '🎯 Target rank and stars? (e.g. Heroic 40 stars, or Grandmaster)'],
    ['stars', '⭐ How many stars do you want to add? (number only)'],
  ]},
  3: { name: 'Diamond Top-Up', steps: [
    ['uid', '💎 Your Free Fire UID?'],
    ['pack', '📦 Which pack? 110 / 231 / 583 / 1,188 / 2,420 diamonds, or Level Up Package'],
  ]},
  4: { name: 'Cheap Data', steps: [
    ['network', '📶 Network? MTN / Airtel / Glo / 9mobile'],
    ['plan', '📦 Plan? (MTN 1GB ₦500, 2GB ₦900, 5GB ₦1,850 · Airtel 2GB ₦900, 5GB ₦2,150 · Glo 1GB ₦300, 2.5GB ₦480 · 9mobile 1GB ₦550)'],
    ['phone', '📱 Phone number to credit?'],
  ]},
  5: { name: 'Gaming Gear', steps: [
    ['item', '🎧 Which item do you want? (e.g. 20,000mAh power bank ₦10,000, earbuds, triggers)'],
    ['location', '📍 Your location for delivery?'],
  ]},
  6: { name: 'Website Creation', steps: [
    ['type', '🌐 Website type? Landing page from ₦10,000 / Business from ₦30,000 / Online store from ₦60,000'],
    ['details', '📝 Describe your website briefly (business name, pages, colours).'],
  ]},
};

function priceFor(choice, data) {
  if (choice === '1') return /high/i.test(data.tier || '') ? 7000 : 2000;
  if (choice === '2') {
    const heroic = /heroic/i.test(data.current || '') && /heroic/i.test(data.target || '')
      && /\b30\b/.test(data.current || '') && /\b40\b/.test(data.target || '');
    return rankPrice(data.stars, heroic);
  }
  if (choice === '4') {
    const plan = (data.plan || '').toLowerCase().replace(/\s/g, '');
    const net = (data.network || '').toLowerCase();
    const table = {
      mtn: { '1gb': 500, '2gb': 900, '5gb': 1850 },
      airtel: { '2gb': 900, '5gb': 2150 },
      glo: { '1gb': 300, '2.5gb': 480 },
      '9mobile': { '1gb': 550 },
    };
    return table[net]?.[plan] || null;
  }
  if (choice === '5' && /power\s?bank/i.test(data.item || '') && /20[,.]?000/.test(data.item || '')) return 10000;
  if (choice === '6') {
    if (/landing/i.test(data.type || '')) return 10000;
    if (/business/i.test(data.type || '')) return 30000;
    if (/store|shop/i.test(data.type || '')) return 60000;
  }
  return null;
}

export function startOrder(sender) {
  pendingOrders.set(sender, { step: 'choose', data: {} });
  return orderMenu();
}

export function cancelOrder(sender) {
  return pendingOrders.delete(sender);
}

export function lastOrder(sender) {
  return load()[sender] || null;
}

export function orderSummary(order) {
  const details = Object.entries(order.data).map(([k, v]) => `• ${k}: ${v}`).join('\n');
  const price = order.price ? formatNaira(order.price) : 'Confirm on WhatsApp before paying';
  const pay = order.choice === '4' ? dataPay() : generalPay();
  return `🧾 *Order Summary — ${order.name}*
${details}
💰 Price: *${price}*

💳 Pay to:
${pay}

📸 After payment, send your payment screenshot here and on WhatsApp ${config.store.whatsapp} so we can confirm and deliver.
🌐 ${config.store.website}`;
}

/** Returns reply text if the message was consumed by the order flow, else null. */
export function handleOrderMessage(sender, text) {
  const state = pendingOrders.get(sender);
  if (!state) return null;
  const input = text.trim();
  if (/^\.?cancel(order)?$/i.test(input)) {
    pendingOrders.delete(sender);
    return '❌ Order cancelled. Type .order to start again.';
  }
  if (state.step === 'choose') {
    if (!flows[input]) return `Please reply with a number from 1 to 6.\n\n${orderMenu()}`;
    state.choice = input;
    state.name = flows[input].name;
    state.step = 0;
    return flows[input].steps[0][1];
  }
  const flow = flows[state.choice];
  const [key] = flow.steps[state.step];
  if (key === 'stars' && !/^\d+$/.test(input)) return '⭐ Please send the number of stars only, e.g. 10';
  state.data[key] = input;
  state.step += 1;
  if (state.step < flow.steps.length) return flow.steps[state.step][1];
  const order = {
    choice: state.choice, name: state.name, data: state.data,
    price: priceFor(state.choice, state.data), at: new Date().toISOString(),
  };
  load()[sender] = order;
  save();
  pendingOrders.delete(sender);
  return orderSummary(order);
}
