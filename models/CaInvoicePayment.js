import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  invoice: { type: mongoose.Schema.Types.ObjectId, ref: 'CaInvoice', required: true, index: true },
  provider: { type: String, enum: ['razorpay', 'manual'], default: 'razorpay' },
  mode: { type: String, enum: ['order', 'payment_link', 'upi_qr', 'bank_transfer', 'cash', 'upi', 'cheque', 'manual'], required: true },
  requestKey: { type: String, trim: true, default: '' },
  providerOrderId: { type: String, trim: true, default: '', index: true },
  providerLinkId: { type: String, trim: true, default: '', index: true },
  providerQrCodeId: { type: String, trim: true, default: '', index: true },
  providerPaymentId: { type: String, trim: true, default: '', index: true },
  providerPaymentIds: { type: [String], default: [] },
  resourceUrl: { type: String, trim: true, default: '' },
  amountPaise: { type: Number, required: true, min: 1 },
  paidPaise: { type: Number, default: 0, min: 0 },
  refundedPaise: { type: Number, default: 0, min: 0 },
  status: { type: String, enum: ['created', 'partially_paid', 'paid', 'failed', 'partially_refunded', 'refunded'], default: 'created', index: true },
  failureReason: { type: String, trim: true, default: '' },
  providerResponse: { type: mongoose.Schema.Types.Mixed, default: {} },
}, { timestamps: true });

schema.index({ owner: 1, requestKey: 1 }, { unique: true, partialFilterExpression: { requestKey: { $type: 'string', $gt: '' } } });
schema.index({ invoice: 1, createdAt: -1 });

export default mongoose.model('CaInvoicePayment', schema);
