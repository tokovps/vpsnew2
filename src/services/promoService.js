// Promo Service — single source of truth for discount logic, home block,
// price formatting, and channel announcements.

const Promo = require('../models/Promo');

function _fmtDate(d) {
  const dt = new Date(d);
  const p = (x) => String(x).padStart(2, '0');
  const months = ['Jan','Feb','Mar','Apr','Mei','Jun','Jul','Agu','Sep','Okt','Nov','Des'];
  return `${p(dt.getDate())} ${months[dt.getMonth()]} ${dt.getFullYear()}`;
}
function _fmtDateTime(d) {
  const dt = new Date(d);
  const p = (x) => String(x).padStart(2, '0');
  return `${_fmtDate(d)} ${p(dt.getHours())}:${p(dt.getMinutes())}`;
}
function rupiah(n) { return 'Rp' + Number(n || 0).toLocaleString('id-ID'); }

const TARGET_LABEL = {
  'vps:low': '☁ VPS LOW', 'vps:basic': '☁ VPS BASIC', 'vps:medium': '☁ VPS MEDIUM',
  'rdp:low': '🖥 RDP LOW', 'rdp:basic': '🖥 RDP BASIC', 'rdp:medium': '🖥 RDP MEDIUM',
};

// Return list of promos currently ACTIVE (enabled, within window, non-voucher).
async function getActivePromos(now = new Date()) {
  return Promo.find({
    enabled: true,
    startAt: { $lte: now },
    endAt: { $gte: now },
    $or: [{ voucherCode: '' }, { voucherCode: { $exists: false } }],
  }).lean();
}

// Same but any promo (including vouchers) — used by scheduler.
async function _allInWindow(now = new Date()) {
  return Promo.find({
    startAt: { $lte: now },
    endAt: { $gte: now },
  });
}

// Get best (largest reduction) discount for a category+tier from ACTIVE (non-voucher) promos.
async function discountFor(category, tier, oldPrice) {
  if (!oldPrice || oldPrice <= 0) return null;
  const key = `${category}:${tier}`;
  const promos = await getActivePromos();
  let best = null;
  for (const p of promos) {
    if (!Array.isArray(p.targets) || !p.targets.includes(key)) continue;
    const off = p.discountType === 'percent'
      ? Math.round(oldPrice * (Math.min(100, p.discountValue) / 100))
      : Math.min(oldPrice, p.discountValue);
    if (!best || off > best.off) best = { promo: p, off, newPrice: Math.max(0, oldPrice - off) };
  }
  return best;
}

// Convenience: apply discount → returns { original, discounted, promo|null }.
async function applyToPrice(oldPrice, category, tier) {
  const d = await discountFor(category, tier, oldPrice);
  if (!d) return { original: oldPrice, discounted: oldPrice, promo: null };
  return { original: oldPrice, discounted: d.newPrice, promo: d.promo, off: d.off };
}

// Formatted price string. If discount active → ~~old~~ new 🔥
async function formatPriceLine(oldPrice, category, tier) {
  const r = await applyToPrice(oldPrice, category, tier);
  if (!r.promo || r.discounted === r.original) return rupiah(oldPrice);
  return `~~${rupiah(r.original)}~~ ${rupiah(r.discounted)} 🔥`;
}

// Home Menu block. Returns empty string when no active promo.
async function homeBlockText() {
  const promos = await getActivePromos();
  if (!promos.length) return '';
  const SEP = '━━━━━━━━━━━━━━━━━━━━';
  const lines = [SEP, '', '🎉 PROMO AKTIF', ''];
  for (const p of promos.slice(0, 5)) {
    const disc = p.discountType === 'percent' ? `${p.discountValue}%` : rupiah(p.discountValue);
    const targets = (p.targets || []).map(t => TARGET_LABEL[t] || t).join(', ');
    lines.push(`🔥 ${targets || p.name} Diskon ${disc}`);
    lines.push(`📅 Berakhir: ${_fmtDate(p.endAt)}`);
    lines.push('');
  }
  lines.push(SEP);
  return lines.join('\n');
}

// Build announcement message text for channel.
function _announceStartText(p) {
  const disc = p.discountType === 'percent' ? `${p.discountValue}%` : rupiah(p.discountValue);
  const targets = (p.targets || []).map(t => TARGET_LABEL[t] || t).join(', ');
  return [
    '🎉 *PROMO DIMULAI*',
    '',
    `🔥 *${p.name}*`,
    p.description ? `_${p.description}_` : '',
    '',
    `💥 Diskon: *${disc}*`,
    targets ? `🎯 Untuk: ${targets}` : '',
    `📅 Berlaku: ${_fmtDateTime(p.startAt)}`,
    `⏳ Berakhir: ${_fmtDateTime(p.endAt)}`,
  ].filter(Boolean).join('\n');
}
function _announceEndText(p) {
  return [
    '🏁 *PROMO SELESAI*',
    '',
    `🔥 *${p.name}*`,
    'Promo telah berakhir. Terima kasih atas antusiasme Anda! 🙏',
  ].join('\n');
}

// Scheduler — post to catalog channel on start/end. Idempotent via announced* flags.
async function runOnce(bot) {
  if (!bot) return;
  const { getSettings } = require('./settingService');
  const s = await getSettings();
  const chan = String(s.catalogChannelId || '').trim();
  if (!chan) return;

  const now = new Date();
  // Newly started
  const startingSoon = await Promo.find({
    enabled: true, announcedStart: false,
    startAt: { $lte: now }, endAt: { $gte: now },
  });
  for (const p of startingSoon) {
    try {
      await bot.telegram.sendMessage(chan, _announceStartText(p), { parse_mode: 'Markdown' });
      p.announcedStart = true;
      await p.save();
    } catch (e) { /* ignore */ }
  }
  // Newly ended
  const justEnded = await Promo.find({
    announcedStart: true, announcedEnd: false, endAt: { $lt: now },
  });
  for (const p of justEnded) {
    try {
      await bot.telegram.sendMessage(chan, _announceEndText(p), { parse_mode: 'Markdown' });
      p.announcedEnd = true;
      await p.save();
    } catch (e) { /* ignore */ }
  }
  // Auto-refresh catalog message so price columns update immediately.
  if (startingSoon.length || justEnded.length) {
    try { require('./catalogService').scheduleUpdate(bot); } catch (_) {}
  }
}

let _timer = null;
function startScheduler(bot, intervalMs = 60 * 1000) {
  if (_timer) return;
  _timer = setInterval(() => { runOnce(bot).catch(() => {}); }, intervalMs);
  runOnce(bot).catch(() => {});
}

module.exports = {
  getActivePromos, discountFor, applyToPrice, formatPriceLine, homeBlockText,
  runOnce, startScheduler, TARGET_LABEL, rupiah,
};
