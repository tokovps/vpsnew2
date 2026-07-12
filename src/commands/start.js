const { mainMenu } = require('../keyboards/user');
const { adminMenu } = require('../keyboards/admin');
const { getSettings } = require('../services/settingService');
const orderService = require('../services/orderService');
const userService = require('../services/userService');
const { isAdmin } = require('../middlewares/auth');
const { setPanel } = require('../handlers/adminPanelStore');
const User = require('../models/User');
const rewardService = require('../services/rewardService');

async function startCommand(ctx) {
  // Capture "isNew" indicator BEFORE we touch firstSeenAt below.
  let _isNewUser = false;
  try {
    const pre = await User.findOne({ telegramId: String(ctx.from.id) }, { firstSeenAt: 1 }).lean();
    _isNewUser = !pre || !pre.firstSeenAt;
  } catch (_) {}

  // ===== Referral capture (before anything else) =====
  try {
    const u = await User.findOne({ telegramId: String(ctx.from.id) });
    if (u) {
      if (!u.firstSeenAt) {
        u.firstSeenAt = u.createdAt || new Date();
        await u.save();
      }
      if (ctx.startPayload && !u.referredBy) {
        const r = await rewardService.tryAttachReferrer(u, ctx.startPayload);
        if (r.ok) {
          try { await ctx.reply(`✅ Anda bergabung melalui referral \`${ctx.startPayload}\``, { parse_mode: 'Markdown' }); } catch (_) {}
        }
      }
      await rewardService.ensureReferralCode(u);
    }
  } catch (e) { console.error('start:referral capture:', e.message); }

  // ═══ DEEP LINK: /start buy_vps  |  /start buy_rdp ═════════════════════
  // Comes from the auto-generated Channel stock post ("🛒 BUY VPS" / "BUY RDP").
  // Instead of just landing on home, jump the user straight into the tier
  // selection flow (with the same stock guard + animation the button uses).
  try {
    const dl = String(ctx.startPayload || '').toLowerCase();
    if (dl === 'buy_vps' || dl === 'buy_rdp') {
      const category = dl === 'buy_vps' ? 'vps' : 'rdp';
      const orderService2 = require('../services/orderService');
      const catalog = require('../services/catalogService');
      const userHandler = require('../handlers/userHandler');
      // First render home so the user has an anchor message the deep-link
      // flow can edit into (Telegram deep-link enters chat with no message).
      const s0 = await getSettings();
      const caption0 = await require('../services/homeCaptionService').buildHomeCaption(ctx);
      const homeMsg = await ctx.replyWithPhoto(s0.homeBanner, {
        caption: caption0, parse_mode: 'Markdown', ...mainMenu(),
      });
      // Fake callbackQuery.message so safeEditMedia knows the anchor.
      ctx.callbackQuery = { message: homeMsg, data: `menu:${category}` };
      // Same guards as bot.action('menu:vps'/'menu:rdp'):
      const active = await orderService2.userActiveOrders(ctx.from.id);
      if (active.length) { await userHandler.renderActiveOrderBlocker(ctx); return; }
      const st = await catalog.getBuyMenuStock();
      if (!st.stock || st.stock <= 0) { await userHandler.renderStockEmpty(ctx, category); return; }
      return userHandler.renderTiers(ctx, category);
    }
  } catch (e) { console.error('start:deep-link:', e.message); }

  // ===== Admin notify: user ran /start (auto-delete via adminNotifyService TTL) =====
  try {
    require('../services/adminNotifyService').notifyStart(ctx.from, _isNewUser);
  } catch (_) {}

  if (await isAdmin(ctx.from.id)) {
    const msg = await ctx.reply(
`👑 *ADMIN PANEL*

Selamat datang, Admin.
Pilih menu di bawah untuk mengelola toko.`,
      { parse_mode: 'Markdown', ...adminMenu() });
    setPanel(ctx.from.id, msg.chat.id, msg.message_id);
    return;
  }

  const s = await getSettings();
  const caption = await require('../services/homeCaptionService').buildHomeCaption(ctx);
  return ctx.replyWithPhoto(s.homeBanner, {
    caption, parse_mode: 'Markdown', ...mainMenu(),
  });
}

module.exports = { startCommand };
