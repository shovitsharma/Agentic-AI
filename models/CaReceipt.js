import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  invoice: { type: mongoose.Schema.Types.ObjectId, ref: 'CaInvoice', required: true, index: true },
  client: { type: mongoose.Schema.Types.ObjectId, ref: 'CaClient', required: true, index: true },
  payment: { type: mongoose.Schema.Types.ObjectId, ref: 'CaInvoicePayment', required: true, index: true },
  providerPaymentId: { type: String, required: true, trim: true },
  receiptNumber: { type: String, required: true, trim: true },
  financialYear: { type: String, required: true, trim: true },
  amountPaise: { type: Number, required: true, min: 1 },
  refundedPaise: { type: Number, default: 0, min: 0 },
  paidAt: { type: Date, required: true },
  refundedAt: { type: Date, default: null },
  status: { type: String, enum: ['paid', 'partially_refunded', 'refunded'], default: 'paid', index: true },
}, { timestamps: true });

schema.index({ owner: 1, receiptNumber: 1 }, { unique: true });
schema.index({ providerPaymentId: 1 }, { unique: true });
schema.index({ owner: 1, createdAt: -1 });
export default mongoose.model('CaReceipt', schema);
