import mongoose from 'mongoose';

const billingWalletSchema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, unique: true, index: true },
  balancePaise: { type: Number, required: true, default: 0, min: 0 },
  lowBalanceThresholdPaise: { type: Number, required: true, default: 1000, min: 0 },
  gstProfile: {
    legalName: { type: String, trim: true, maxlength: 160, default: '' },
    gstin: { type: String, trim: true, uppercase: true, maxlength: 15, default: '' },
    billingEmail: { type: String, trim: true, lowercase: true, maxlength: 254, default: '' },
    address: { type: String, trim: true, maxlength: 500, default: '' },
  },
}, { timestamps: true });

export default mongoose.model('BillingWallet', billingWalletSchema);
