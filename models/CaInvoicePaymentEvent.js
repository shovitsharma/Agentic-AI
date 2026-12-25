import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  providerEventId: { type: String, required: true, trim: true, unique: true },
  event: { type: String, required: true, trim: true },
  invoice: { type: mongoose.Schema.Types.ObjectId, ref: 'CaInvoice', default: null, index: true },
  payment: { type: mongoose.Schema.Types.ObjectId, ref: 'CaInvoicePayment', default: null, index: true },
  providerPaymentId: { type: String, trim: true, default: '' },
  amountPaise: { type: Number, default: 0, min: 0 },
  status: { type: String, enum: ['processing', 'processed', 'ignored'], default: 'processing', index: true },
  note: { type: String, trim: true, default: '' },
  processedAt: { type: Date, default: null },
}, { timestamps: true });

export default mongoose.model('CaInvoicePaymentEvent', schema);
