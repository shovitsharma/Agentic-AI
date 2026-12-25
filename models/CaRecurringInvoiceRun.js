import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  recurringInvoice: { type: mongoose.Schema.Types.ObjectId, ref: 'CaRecurringInvoice', required: true, index: true },
  period: { type: String, required: true, trim: true },
  status: { type: String, enum: ['pending', 'completed', 'failed'], default: 'pending', index: true },
  invoice: { type: mongoose.Schema.Types.ObjectId, ref: 'CaInvoice', default: null },
  error: { type: String, trim: true, maxlength: 500, default: '' },
  attemptedAt: { type: Date, default: Date.now },
}, { timestamps: true });

schema.index({ recurringInvoice: 1, period: 1 }, { unique: true });

export default mongoose.model('CaRecurringInvoiceRun', schema);
