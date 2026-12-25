import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  invoice: { type: mongoose.Schema.Types.ObjectId, ref: 'CaInvoice', required: true, index: true },
  client: { type: mongoose.Schema.Types.ObjectId, ref: 'CaClient', default: null },
  dedupeKey: { type: String, required: true, trim: true, unique: true },
  kind: { type: String, enum: ['before_due', 'overdue'], required: true },
  status: { type: String, enum: ['sending', 'sent', 'skipped', 'failed'], default: 'sending', index: true },
  email: { type: String, trim: true, default: '' },
  attemptCount: { type: Number, default: 0 },
  error: { type: String, trim: true, default: '' },
  sentAt: { type: Date, default: null },
}, { timestamps: true });

schema.index({ invoice: 1, kind: 1, createdAt: -1 });
export default mongoose.model('CaInvoiceReminder', schema);
