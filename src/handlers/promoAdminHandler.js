// Promo Center — admin CRUD handlers.
// Wizard bertahap menggunakan sessionStore (satu prompt per langkah)
// agar UX konsisten dengan Single-Message UI.
const { Markup } = require('telegraf');
const { safeEditText, answerCb, respondInSession, respondSaved } = require('../utils/safeEdit');
const { cancelKb, promoCenterMenu } = require('../keyboards/admin');
const { setSession, clearSession, getSession, openInputSession } = require('./sessionStore');
const Promo = require('../models/Promo');
const promoSvc = require('../services/promoService');

const CAT_TIERS = ['vps:low', 'vps:basic', 'vps:medium', 'rdp:low', 'rdp:basic', 'rdp:medium'];

function _parseDate(s) {
  // Accept: "YYYY-MM-DD HH:mm" or "YYYY-MM-DD"
  const m = String(s).trim().match(/^(\d{4})-(\d{2})-(\d{2})(?:\s+(\d{1,2}):(\d{2}))?$/);
  if (!m) return null;
  const [_, Y, M, D, h = '00', mi = '00'] = m;
  const d = new Date(Number(Y), Number(M) - 1, Number(D), Number(h), Number(mi), 0);
  if (isNaN(d.getTime())) return null;
  return d;
}
function _fmt(d) {
  const p = (x) => String(x).padStart(2, '0');
  const dt = new Date(d);
  return `${dt.getFullYear()}-${p(dt.getMonth() + 1)}-${p(dt.getDate())} ${p(dt.getHours())}:${p(dt.getMinutes())}`;
}

async function showHome(ctx) {
  const now = new Date();
  const active = await Promo.countDocuments({ enabled: true, startAt: { $lte: now }, endAt: { $gte: now } });
  const upcoming = await Promo.countDocuments({ enabled: true, startAt: { $gt: now } });
  const expired = await Promo.countDocuments({ endAt: { $lt: now } });
  await safeEditText(ctx,
`🎉 *PROMO CENTER*

📊 Aktif Sekarang : *${active}*
⏳ Menunggu Jadwal : *${upcoming}*
🏁 Selesai : *${expired}*

Pilih menu di bawah:`,
    { parse_mode: 'Markdown', ...promoCenterMenu() });
  await answerCb(ctx);
}

async function showList(ctx, activeOnly) {
  const now = new Date();
  const filter = activeOnly
    ? { enabled: true, startAt: { $lte: now }, endAt: { $gte: now } }
    : {};
  const rows = await Promo.find(filter).sort({ startAt: -1 }).limit(20).lean();
  const btns = rows.map(p => {
    const isActive = p.enabled && p.startAt <= now && p.endAt >= now;
    const state = !p.enabled ? '⏸' : isActive ? '🟢' : (p.startAt > now ? '⏳' : '🏁');
    const disc = p.discountType === 'percent' ? `${p.discountValue}%` : `Rp${p.discountValue}`;
    return [Markup.button.callback(`${state} ${p.name} · ${disc}${p.voucherCode ? ' 🎟' : ''}`, `a:promo:d:${p._id}`)];
  });
  btns.push([Markup.button.callback('⬅️ Back', 'a:promo:home')]);
  await safeEditText(ctx,
    `${activeOnly ? '📊 *PROMO AKTIF*' : '📅 *SEMUA PROMO*'}\n\n${rows.length ? `Total: *${rows.length}*` : '_(kosong)_'}`,
    { parse_mode: 'Markdown', ...Markup.inlineKeyboard(btns) });
  await answerCb(ctx);
}

async function showDetail(ctx, id) {
  const p = await Promo.findById(id).lean();
  if (!p) { await answerCb(ctx, '⚠️ Tidak ditemukan', true); return showList(ctx, false); }
  const disc = p.discountType === 'percent' ? `${p.discountValue}%` : `Rp${p.discountValue}`;
  const targets = (p.targets || []).map(t => promoSvc.TARGET_LABEL[t] || t).join(', ') || '(semua tier?)';
  const now = new Date();
  const state = !p.enabled ? '⏸ Non-aktif' : (p.startAt <= now && p.endAt >= now) ? '🟢 Aktif' : (p.startAt > now ? '⏳ Menunggu' : '🏁 Selesai');
  const body =
`🎉 *${p.name}*

${p.description ? `_${p.description}_\n\n` : ''}💥 Diskon: *${disc}*
🎯 Target: ${targets}
📅 Mulai : ${_fmt(p.startAt)}
⏳ Selesai: ${_fmt(p.endAt)}
📌 Status : ${state}
${p.voucherCode ? `🎟 Kode: \`${p.voucherCode}\`` : ''}`;
  await safeEditText(ctx, body, {
    parse_mode: 'Markdown',
    ...Markup.inlineKeyboard([
      [Markup.button.callback(p.enabled ? '⏸ Nonaktifkan' : '▶️ Aktifkan', `a:promo:tog:${p._id}`)],
      [Markup.button.callback('🗑 Hapus', `a:promo:del:${p._id}`)],
      [Markup.button.callback('⬅️ Back', 'a:promo:list:all')],
    ]),
  });
  await answerCb(ctx);
}

async function toggle(ctx, id) {
  const p = await Promo.findById(id);
  if (!p) return;
  p.enabled = !p.enabled;
  await p.save();
  await answerCb(ctx, p.enabled ? '▶️ Aktif' : '⏸ Non-aktif');
  return showDetail(ctx, id);
}
async function confirmDel(ctx, id) {
  await safeEditText(ctx, '🗑 *Hapus promo ini?*\n\nAksi tidak dapat dibatalkan.', {
    parse_mode: 'Markdown',
    ...Markup.inlineKeyboard([
      [Markup.button.callback('✅ Ya, Hapus', `a:promo:delok:${id}`)],
      [Markup.button.callback('❌ Batal', `a:promo:d:${id}`)],
    ]),
  });
  await answerCb(ctx);
}
async function doDelete(ctx, id) {
  await Promo.deleteOne({ _id: id });
  await answerCb(ctx, '🗑 Terhapus');
  return showList(ctx, false);
}

// ===== Wizard: tambah promo =====
async function startAdd(ctx, isVoucher) {
  openInputSession(ctx, { action: 'promo_add', step: 'name', draft: { voucher: !!isVoucher }, returnTo: 'a:promo:home' });
  await safeEditText(ctx,
`${isVoucher ? '🎟 *TAMBAH VOUCHER*' : '➕ *TAMBAH PROMO*'}

Langkah 1/7 — *Nama Promo*
Contoh: _Flash Sale Weekend_

Kirim nama promo:`,
    { parse_mode: 'Markdown', ...cancelKb('a:promo:home') });
  await answerCb(ctx);
}

// Called by adminHandler.handleAdminText when session.action === 'promo_add' or 'promo_add_targets_extra'.
async function handleText(ctx) {
  const session = getSession(ctx.from.id);
  if (!session || session.action !== 'promo_add') return false;
  const text = String(ctx.message.text || '').trim();
  const d = session.draft;

  const advance = async (nextStep, promptText) => {
    setSession(ctx.from.id, { ...session, step: nextStep });
    return respondInSession(ctx, promptText, { parse_mode: 'Markdown', ...cancelKb('a:promo:home') });
  };

  switch (session.step) {
    case 'name': {
      if (!text) return respondInSession(ctx, '⚠️ Kosong. Kirim ulang nama promo:', { parse_mode: 'Markdown', ...cancelKb('a:promo:home') });
      d.name = text;
      return advance('description',
`Langkah 2/7 — *Deskripsi* (opsional)
Kirim deskripsi, atau ketik \`-\` untuk kosong:`);
    }
    case 'description': {
      d.description = text === '-' ? '' : text;
      return advance('start',
`Langkah 3/7 — *Tanggal Mulai*
Format: \`YYYY-MM-DD HH:mm\` (contoh: \`2026-07-05 20:00\`)`);
    }
    case 'start': {
      const dt = _parseDate(text);
      if (!dt) return respondInSession(ctx, '⚠️ Format salah. Contoh: `2026-07-05 20:00`\n\nKirim ulang:', { parse_mode: 'Markdown', ...cancelKb('a:promo:home') });
      d.startAt = dt;
      return advance('end',
`Langkah 4/7 — *Tanggal Berakhir*
Format: \`YYYY-MM-DD HH:mm\``);
    }
    case 'end': {
      const dt = _parseDate(text);
      if (!dt) return respondInSession(ctx, '⚠️ Format salah. Contoh: `2026-07-12 23:59`\n\nKirim ulang:', { parse_mode: 'Markdown', ...cancelKb('a:promo:home') });
      if (dt <= d.startAt) return respondInSession(ctx, '⚠️ Tanggal berakhir harus > tanggal mulai. Kirim ulang:', { parse_mode: 'Markdown', ...cancelKb('a:promo:home') });
      d.endAt = dt;
      return advance('type',
`Langkah 5/7 — *Jenis Diskon*
Ketik \`percent\` atau \`nominal\`:`);
    }
    case 'type': {
      const t = text.toLowerCase();
      if (t !== 'percent' && t !== 'nominal') return respondInSession(ctx, '⚠️ Ketik `percent` atau `nominal` saja.', { parse_mode: 'Markdown', ...cancelKb('a:promo:home') });
      d.discountType = t;
      return advance('value',
`Langkah 6/7 — *Nilai Diskon*
${t === 'percent' ? 'Kirim angka 1-100 (persen).' : 'Kirim angka nominal Rupiah, tanpa titik/Rp.'}`);
    }
    case 'value': {
      const n = parseInt(text.replace(/\D/g, ''), 10);
      if (!n || n < 1 || (d.discountType === 'percent' && n > 100)) return respondInSession(ctx, '⚠️ Nilai tidak valid. Kirim ulang:', { parse_mode: 'Markdown', ...cancelKb('a:promo:home') });
      d.discountValue = n;
      return advance('targets',
`Langkah 7/7 — *Target Tier*
Kirim daftar tier dipisah koma. Pilihan:
\`vps:low\`, \`vps:basic\`, \`vps:medium\`, \`rdp:low\`, \`rdp:basic\`, \`rdp:medium\`

Contoh: \`vps:low, vps:basic\`
Atau ketik \`all\` untuk semua tier.`);
    }
    case 'targets': {
      let list;
      if (text.toLowerCase() === 'all') list = [...CAT_TIERS];
      else list = text.split(',').map(x => x.trim().toLowerCase()).filter(x => CAT_TIERS.includes(x));
      if (!list.length) return respondInSession(ctx, '⚠️ Tidak ada tier valid. Kirim ulang:', { parse_mode: 'Markdown', ...cancelKb('a:promo:home') });
      d.targets = list;

      if (d.voucher) {
        setSession(ctx.from.id, { ...session, step: 'voucher_code' });
        return respondInSession(ctx, '🎟 *Kode Voucher* (huruf/angka, tanpa spasi):', { parse_mode: 'Markdown', ...cancelKb('a:promo:home') });
      }
      return _savePromo(ctx, d);
    }
    case 'voucher_code': {
      const code = text.replace(/\s+/g, '').toUpperCase();
      if (code.length < 3) return respondInSession(ctx, '⚠️ Kode terlalu pendek. Min 3 karakter.', { parse_mode: 'Markdown', ...cancelKb('a:promo:home') });
      d.voucherCode = code;
      return _savePromo(ctx, d);
    }
  }
  return true;
}

async function _savePromo(ctx, d) {
  const p = await Promo.create({
    name: d.name,
    description: d.description || '',
    startAt: d.startAt,
    endAt: d.endAt,
    discountType: d.discountType,
    discountValue: d.discountValue,
    targets: d.targets,
    voucherCode: d.voucherCode || '',
    enabled: true,
  });
  clearSession(ctx.from.id);
  const body =
`✅ *Promo tersimpan*

🎉 ${p.name}
💥 ${p.discountType === 'percent' ? p.discountValue + '%' : 'Rp' + p.discountValue}
📅 ${_fmt(p.startAt)} → ${_fmt(p.endAt)}
${p.voucherCode ? '🎟 Kode: `' + p.voucherCode + '`' : ''}

_Bot akan otomatis mengaktifkan & mengumumkan sesuai jadwal._`;
  return respondSaved(ctx, body, 'a:promo:home', '🎉 Ke Promo Center');
}

module.exports = { showHome, showList, showDetail, toggle, confirmDel, doDelete, startAdd, handleText };
