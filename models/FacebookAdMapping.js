import mongoose from 'mongoose';

// Per-ad (or per-campaign / per-form fallback) routing to an employee.
// Empty ad_id acts as the catch-all for its campaign/form scope.
const schema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  page_id: { type: String, required: true, trim: true },
  ad_id: { type: String, default: '', trim: true },
  campaign_id: { type: String, default: '', trim: true },
  form_id: { type: String, default: '', trim: true },
  flow: { type: mongoose.Schema.Types.ObjectId, ref: 'Flow', required: true },
  enabled: { type: Boolean, default: true },
}, { timestamps: true });

schema.index({ owner: 1, page_id: 1, ad_id: 1, form_id: 1 }, { unique: true });
schema.index({ owner: 1, page_id: 1, campaign_id: 1 });

export default mongoose.model('FacebookAdMapping', schema);
