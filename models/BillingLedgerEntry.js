import mongoose from 'mongoose';

const billingLedgerEntrySchema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  wallet: { type: mongoose.Schema.Types.ObjectId, ref: 'BillingWallet', required: true },
  type: { type: String, enum: ['credit', 'debit', 'refund'], required: true },
  amountPaise: { type: Number, required: true, min: 1 },
  balanceAfterPaise: { type: Number, required: true, min: 0 },
  description: { type: String, required: true, maxlength: 240 },
  source: { type: String, enum: ['payment', 'call', 'call-block', 'adjustment', 'refund', 'sandbox'], required: true },
  sourceId: { type: String, required: true, index: true },
  metadata: { type: mongoose.Schema.Types.Mixed, default: {} },
  prevHash: { type: String, default: 'GENESIS' },
  entryHash: { type: String, default: '' },
}, { timestamps: true });

billingLedgerEntrySchema.index({ owner: 1, createdAt: -1 });
billingLedgerEntrySchema.index({ owner: 1, source: 1, sourceId: 1 }, { unique: true });

export default mongoose.model('BillingLedgerEntry', billingLedgerEntrySchema);
