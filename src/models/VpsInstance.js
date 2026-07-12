const mongoose = require('mongoose');

const vpsInstanceSchema = new mongoose.Schema({
  orderId: { type: String, required: true, index: true },
  userId: { type: String, required: true, index: true },
  provider: { type: String, required: true },
  apiId: { type: String, default: '' },

  instanceId: { type: String, default: '' },     // provider-side instance id
  region: { type: String, default: '' },
  imageId: { type: String, default: '' },
  osLabel: { type: String, default: '' },
  size: { type: String, default: '' },
  publicIp: { type: String, default: '' },
  privateIp: { type: String, default: '' },
  username: { type: String, default: 'root' },
  password: { type: String, default: '' },
  sshKeyName: { type: String, default: '' },

  status: { type: String, default: 'creating' }, // creating | running | stopped | offline | error | terminated | destroyed
  errorMessage: { type: String, default: '' },
  raw: { type: mongoose.Schema.Types.Mixed, default: {} },
  lastHealthAt: { type: Date, default: null },
  lastHealthStatus: { type: String, default: '' },
  hostname: { type: String, default: '' },
}, { timestamps: true });

module.exports = mongoose.model('VpsInstance', vpsInstanceSchema);
