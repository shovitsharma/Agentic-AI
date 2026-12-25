import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  wabaId: { type: String, trim: true, required: true },
  phoneNumberId: { type: String, trim: true, required: true },
  accessToken: { type: String, required: true, select: false },
  registrationPin: { type: String, select: false, default: '' },
  displayPhoneNumber: { type: String, trim: true, default: '' },
  verifiedName: { type: String, trim: true, default: '' },
  qualityRating: { type: String, trim: true, default: '' },
  status: { type: String, enum: ['connected', 'disabled'], default: 'connected' },
  lastValidatedAt: { type: Date, default: null },
  webhookStatus: { type: String, enum: ['unknown', 'subscribed', 'error'], default: 'unknown' },
  webhookError: { type: String, trim: true, default: '' },
  flowPublicKey: { type: String, trim: true, default: '' },
  flowPrivateKey: { type: String, select: false, default: '' },
  flowKeyRegisteredAt: { type: Date, default: null },
  businessProfile: { type: mongoose.Schema.Types.Mixed, default: {} },
}, { timestamps: true });

schema.index({ workspaceId: 1 }, { unique: true });
schema.index({ phoneNumberId: 1 }, { unique: true });

export default mongoose.model('WhatsAppConnection', schema);
