import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  providerEventId: { type: String, required: true, unique: true, index: true },
  event: { type: String, required: true },
  payload: { type: mongoose.Schema.Types.Mixed, required: true },
  processedAt: { type: Date, default: null },
}, { timestamps: true });

export default mongoose.model('BillingWebhookEvent', schema);
