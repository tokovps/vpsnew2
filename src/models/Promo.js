const mongoose = require('mongoose');

// Promo & Voucher (single collection).
// - `voucherCode` empty → auto-promo (berlaku untuk semua pembeli).
// - `voucherCode` terisi → berlaku hanya untuk pesanan yang memakai kode.
// - Jendela aktif = startAt <= now <= endAt (dievaluasi realtime, tidak butuh cron
//   untuk "mengaktifkan/menonaktifkan"; scheduler hanya untuk pengumuman channel).
const promoSchema = new mongoose.Schema({
  name: { type: String, required: true },
  description: { type: String, default: '' },
  startAt: { type: Date, required: true },
  endAt: { type: Date, required: true },
  // Manual override — bila false, promo dianggap NON-aktif meski dalam jendela.
  enabled: { type: Boolean, default: true },
  discountType: { type: String, enum: ['nominal', 'percent'], required: true },
  discountValue: { type: Number, required: true, min: 0 },
  // Sasaran: array of "vps:low" | "vps:basic" | "vps:medium" | "rdp:low" | ...
  targets: { type: [String], default: [] },
  voucherCode: { type: String, default: '', index: true, uppercase: true, trim: true },
  // Pengumuman channel — supaya tidak double-post.
  announcedStart: { type: Boolean, default: false },
  announcedEnd: { type: Boolean, default: false },
}, { timestamps: true });

promoSchema.index({ enabled: 1, startAt: 1, endAt: 1 });

module.exports = mongoose.model('Promo', promoSchema);
