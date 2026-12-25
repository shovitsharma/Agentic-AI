import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  provider: { type: String, enum: ['razorpay'], default: 'razorpay' },
  providerOrderId: { type: String, required: true, unique: true, index: true },
  providerPaymentId: { type: String, default: '', index: true },
  amountPaise: { type: Number, required: true, min: 1 },
  subtotalPaise: { type: Number, min: 1 },
  gstPaise: { type: Number, min: 0, default: 0 },
  chargePaise: { type: Number, min: 1 },
  creditPaise: { type: Number, min: 1 },
  status: { type: String, enum: ['created', 'paid', 'failed'], default: 'created' },
  failureReason: { type: String, default: '' },
  providerResponse: { type: mongoose.Schema.Types.Mixed, default: {} },
}, { timestamps: true });

schema.index({ owner: 1, createdAt: -1 });
export default mongoose.model('BillingPaymentOrder', schema);
