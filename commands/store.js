import { storeMenu, sensitivityText, rankText, diamondsText, dataText, gearText, websiteText, payText } from '../lib/store.js';
import { groupSettings, saveSettings } from '../lib/settings.js';
import { recordMember, memberRankInfo, formatRank } from '../lib/memberrank.js';
import { numberOf, targetJids } from '../lib/utils.js';

const cmd = (name, aliases, desc, run) => ({ name, aliases, category: 'STORE', desc, run });

export default [
  cmd('store', ['catalog'], 'Store menu + prices', async (ctx) => ctx.reply(storeMenu())),
  cmd('sensitivity', ['sensi', 'sens'], 'Sensitivity setup Medium ₦2,000 / High ₦7,000', async (ctx) => ctx.reply(sensitivityText())),
  // In a group, .rank @user shows that member's tenure rank; plain .rank
  // (and private chat) keeps the store Rank Up Deal.
  cmd('rank', ['rankup'], 'Rank Up Deal ₦50/star (in a group: .rank @user = member rank)', async (ctx) => {
    if (ctx.isGroup) {
      const [target] = targetJids(ctx);
      if (target) {
        const g = groupSettings(ctx.jid);
        const { created } = recordMember(g, target);
        if (created) saveSettings();
        return ctx.reply(formatRank(memberRankInfo(g, target), `@${numberOf(target)}`), { mentions: [target] });
      }
    }
    return ctx.reply(rankText());
  }),
  cmd('diamonds', ['dm', 'diamond', 'topup'], 'Diamond top-up by UID', async (ctx) => ctx.reply(diamondsText())),
  cmd('data', ['airtime'], 'Cheap data & airtime prices', async (ctx) => ctx.reply(dataText())),
  cmd('gear', ['powerbank', 'products'], 'Gaming gear / power bank', async (ctx) => ctx.reply(gearText())),
  cmd('website', ['web', 'site'], 'Website creation promo', async (ctx) => ctx.reply(websiteText())),
  cmd('pay', ['account', 'payment', 'bank'], 'Payment account numbers', async (ctx) => ctx.reply(payText())),
];
