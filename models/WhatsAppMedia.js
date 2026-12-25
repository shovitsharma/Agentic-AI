import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  workspaceId: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  phoneNumberId: { type: String, required: true, index: true },
  mediaId: { type: String, required: true },
  mimeType: { type: String, required: true },
  filename: { type: String, default: '' },
  purpose: { type: String, enum: ['message', 'template', 'inbound'], default: 'message' },
  // Background intake state for inbound media that may belong to a CA client.
  // A sweeper retries rows that are pending, failed, or stuck processing.
  caStatus: { type: String, enum: ['pending', 'processing', 'done', 'skipped', 'failed'], default: undefined },
  caAttempts: { type: Number, default: 0, min: 0 },
  caError: { type: String, trim: true, maxlength: 300, default: '' },
  caClientId: { type: mongoose.Schema.Types.ObjectId, ref: 'CaClient', default: null },
  caDocId: { type: mongoose.Schema.Types.ObjectId, default: null },
  caProcessedAt: { type: Date, default: null },
  // Raw bytes, stored only for template headers so the edit preview can render
  // them later (Meta header_handles cannot be downloaded back from Meta).
  data: { type: Buffer, default: undefined },
}, { timestamps: true });
schema.index({ workspaceId: 1, mediaId: 1 }, { unique: true });
schema.index({ purpose: 1, caStatus: 1, createdAt: 1 });
export default mongoose.model('WhatsAppMedia', schema);
