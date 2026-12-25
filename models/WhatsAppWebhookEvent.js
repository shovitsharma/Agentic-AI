import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  eventHash: { type: String, required: true, unique: true, index: true },
  phoneNumberId: { type: String, trim: true, default: '', index: true },
  status: { type: String, enum: ['processing', 'processed', 'failed'], default: 'processing' },
  attempts: { type: Number, default: 1, min: 1 },
  error: { type: String, trim: true, default: '' },
  processedAt: { type: Date, default: null },
}, { timestamps: true });

schema.index({ createdAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 30 });

export default mongoose.model('WhatsAppWebhookEvent', schema);
