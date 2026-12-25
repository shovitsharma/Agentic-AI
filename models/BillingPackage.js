import mongoose from 'mongoose';
import { TIERS } from '../utils/voiceTiers.js';

// DB-driven pricing: voice tiers with per-minute rates, top-up presets and
// bounds, and the GST rate. The billing modal fetches the active package;
// createOrder validates against it and computes GST server-side.
const tierSchema = new mongoose.Schema({
  tier: { type: String, enum: ['static', 'value', 'standard', 'premium'], required: true },
  label: { type: String, required: true },
  ratePaisePerMin: { type: Number, required: true, min: 1 },
}, { _id: false });

const billingPackageSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true, index: true },
  label: { type: String, default: '' },
  tiers: { type: [tierSchema], required: true },
  presetsPaise: { type: [Number], default: [] },
  minPaise: { type: Number, required: true, min: 1 },
  maxPaise: { type: Number, required: true, min: 1 },
  gstRateBps: { type: Number, required: true, min: 0, max: 10000, default: 1800 },
  lowBalanceThresholdPaise: { type: Number, default: 1000, min: 0 },
  // Provider -> tier map (single source of truth; FE resolves tier labels
  // from this). Editable via PATCH /billing/packages like rates.
  providerTiers: { type: mongoose.Schema.Types.Mixed, default: () => ({ ...TIERS }) },
  active: { type: Boolean, default: true, index: true },
}, { timestamps: true });

export const defaultPackage = () => ({
  key: 'vivcall-inr-1',
  label: 'Vivcall credits (INR)',
  tiers: [
    { tier: 'static', label: 'Static audio', ratePaisePerMin: 200 },
    { tier: 'value', label: 'Value', ratePaisePerMin: 350 },
    { tier: 'standard', label: 'Standard', ratePaisePerMin: 500 },
    { tier: 'premium', label: 'Premium', ratePaisePerMin: 680 },
  ],
  presetsPaise: [149900, 299900, 999900, 2499900, 5000000],
  minPaise: 100,
  maxPaise: 5000000,
  gstRateBps: 1800,
  lowBalanceThresholdPaise: 1000,
  providerTiers: { ...TIERS },
  active: true,
});

export const activePackage = async () => {
  let pkg = await mongoose.model('BillingPackage').findOne({ active: true }).lean();
  if (!pkg) {
    pkg = await mongoose.model('BillingPackage').findOneAndUpdate(
      { key: 'vivcall-inr-1' }, { $setOnInsert: defaultPackage() }, { upsert: true, new: true },
    ).lean();
  } else if (!pkg.tiers?.some((tier) => tier.tier === 'static')) {
    pkg = await mongoose.model('BillingPackage').findOneAndUpdate(
      { _id: pkg._id, 'tiers.tier': { $ne: 'static' } },
      { $push: { tiers: { $each: [{ tier: 'static', label: 'Static audio', ratePaisePerMin: 200 }], $position: 0 } } },
      { new: true },
    ).lean() || pkg;
  }
  return pkg;
};

export default mongoose.model('BillingPackage', billingPackageSchema);
