// Home caption builder — used by /start (first render) and renderHome() (edit).
// All data pulled REALTIME. Layout editable via Admin Panel → 🏠 Kelola Home.

const { getSettings } = require('./settingService');
const userService = require('./userService');
const orderService = require('./orderService');
const catalogService = require('./catalogService');
const PaymentConfig = require('../models/PaymentConfig');

const SEP = '━━━━━━━━━━━━━━━━━━━━';

function _emoji(state) {
  return state === 'online' ? '🟢' : state === 'limited' ? '🟡' : '🔴';
}
function _label(state) {
  return state === 'online' ? 'Online' : state === 'limited' ? 'Terbatas' : 'Offline';
}
function _stateFromStock(n) {
  if (n > 5) return 'online';
  if (n >= 1) return 'limited';
  return 'offline';
}
async function _paymentState() {
  // Binary: 🟢 Online (min 1 gateway enabled) atau 🔴 Offline. Tidak ada 🟡.
  try {
    const on = await PaymentConfig.countDocuments({ enabled: true });
    return on > 0 ? 'online' : 'offline';
  } catch (_) { return 'offline'; }
}

async function buildHomeCaption(ctx) {
  const [s, totalUsers, txSuccess, myTx, stock, payState] = await Promise.all([
    getSettings(),
    userService.countUsers(),
    orderService.countAllSuccess(),
    orderService.countUserSuccess(ctx.from.id),
    catalogService.getStock(),
    _paymentState(),
  ]);

  const userName = [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(' ') || '-';
  const stockN = Number(stock.ready) || 0;
  const vpsState = _stateFromStock(stockN);
  const rdpState = _stateFromStock(stockN);
  const eta = String(stock.etaLine || '').replace(/^[^A-Za-z0-9±]+/, '').replace(/^Estimasi Aktivasi\s*:\s*±?/i, '');
  const etaText = (s.homeActivationOverride && String(s.homeActivationOverride).trim()) || eta || 'Tidak Tersedia';

  const parts = [
    SEP,
    '',
    (s.homeTitle || 'SELAMAT DATANG 🔥'),
    '',
    (s.homeSubtitle || ''),
    '',
  ];
  // Promo block (only shown when active). Block sudah mengandung SEP di awal/akhir.
  let hasPromoBlock = false;
  try {
    const promoBlock = await require('./promoService').homeBlockText();
    if (promoBlock) { parts.push(promoBlock); parts.push(''); hasPromoBlock = true; }
  } catch (_) {}
  if (!hasPromoBlock) parts.push(SEP);
  parts.push(...[
    '',
    'INFORMASI USER 👤',
    '',
    `🆔 ID User : \`${ctx.from.id}\``,
    '',
    `👤 Nama User : ${userName}`,
    '',
    `💰 Transaksi User : ${myTx}`,
    '',
    SEP,
    '',
    'INFORMASI BOT 🤖',
    '',
    `👥 Total User : ${totalUsers}`,
    '',
    `💯 Transaksi Sukses : ${txSuccess}`,
    '',
    SEP,
    '',
    'STATUS LAYANAN 🟢',
    '',
    `☁️ VPS : ${_emoji(vpsState)} ${_label(vpsState)}`,
    '',
    `🖥️ RDP : ${_emoji(rdpState)} ${_label(rdpState)}`,
    '',
    `💳 Payment : ${_emoji(payState)} ${_label(payState)}`,
    '',
    SEP,
    '',
    'STOCK READY 📦',
    '',
    `☁️ VPS : ${stockN}`,
    '',
    `🖥️ RDP : ${stockN}`,
    '',
    `⚡ Estimasi Aktivasi : ±${etaText}`,
    '',
    SEP,
  ]);
  if (s.homeFooter && String(s.homeFooter).trim()) {
    parts.push('');
    parts.push(String(s.homeFooter));
    parts.push(SEP);
  }
  parts.push('');
  parts.push(s.homeMenuPrompt || 'Silakan Pilih Menu Dibawah 👇');
  return parts.filter(x => x !== null && x !== undefined).join('\n');
}

module.exports = { buildHomeCaption };
