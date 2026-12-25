import mongoose from 'mongoose';

export const CA_WEBHOOK_EVENTS = [
  'client.created', 'client.updated', 'client.archived',
  'document.created', 'document.updated', 'document.deleted',
  'invoice.created', 'invoice.updated', 'invoice.sent',
];

const schema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  name: { type: String, required: true, trim: true, maxlength: 80 },
  url: { type: String, required: true, maxlength: 2048 },
  events: { type: [{ type: String, enum: CA_WEBHOOK_EVENTS }], default: [] },
  secretEncrypted: { type: String, required: true },
  active: { type: Boolean, default: true },
  lastDeliveredAt: { type: Date, default: null },
}, { timestamps: true });

export default mongoose.model('CaWebhookEndpoint', schema);
