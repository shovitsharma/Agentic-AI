import mongoose from 'mongoose';

// One row per connected Facebook Page per workspace owner. Employees (flows)
// are reached through FacebookAdMapping, not through this row.
const schema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  page_id: { type: String, required: true, trim: true },
  page_name: { type: String, default: '' },
  access_token: { type: String, required: true },
  user_access_token: { type: String, default: '' },
  ad_account_ids: { type: [String], default: [] },
  form_ids: { type: [String], default: [] },
  default_flow: { type: mongoose.Schema.Types.ObjectId, ref: 'Flow', default: null },
  // Legacy per-employee column, kept for migration only.
  flow: { type: mongoose.Schema.Types.ObjectId, ref: 'Flow', default: null },
  enabled: { type: Boolean, default: true },
  last_validated_at: { type: Date, default: Date.now },
}, { timestamps: true });

schema.index({ owner: 1, page_id: 1 }, { unique: true });
schema.index({ flow: 1 });
schema.index({ page_id: 1, enabled: 1 });

export default mongoose.model('FacebookLeadConnection', schema);
