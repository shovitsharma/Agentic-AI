import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  endpoint: { type: mongoose.Schema.Types.ObjectId, ref: 'CaWebhookEndpoint', required: true },
  eventId: { type: String, required: true },
  event: { type: String, required: true },
  payload: { type: mongoose.Schema.Types.Mixed, required: true },
  status: { type: String, enum: ['pending', 'delivered', 'failed'], default: 'pending', index: true },
  attempts: { type: Number, default: 0 },
  responseStatus: { type: Number, default: null },
  lastError: { type: String, default: '' },
  deliveredAt: { type: Date, default: null },
}, { timestamps: true });

schema.index({ endpoint: 1, eventId: 1 }, { unique: true });
schema.index({ owner: 1, createdAt: -1 });
export default mongoose.model('CaWebhookDelivery', schema);
