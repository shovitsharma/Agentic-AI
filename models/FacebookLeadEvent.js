import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  leadgen_id: { type: String, required: true, unique: true, index: true },
  page_id: { type: String, required: true, index: true },
  flow: { type: mongoose.Schema.Types.ObjectId, ref: 'Flow', default: null },
  form_id: { type: String, default: '' },
  ad_id: { type: String, default: '', index: true },
  ad_name: { type: String, default: '' },
  campaign_id: { type: String, default: '' },
  campaign_name: { type: String, default: '' },
  unmapped: { type: Boolean, default: false },
  phone: { type: String, default: '' },
  payload: { type: mongoose.Schema.Types.Mixed, default: {} },
  status: { type: String, enum: ['received', 'queued', 'dialing', 'called', 'answered', 'qualified', 'callback', 'unreachable', 'skipped', 'failed'], default: 'received' },
  error: { type: String, default: '' },
  call_id: { type: String, default: '', index: true },
  attempt_count: { type: Number, default: 0, min: 0 },
  next_attempt_at: { type: Date, default: null, index: true },
}, { timestamps: true });

schema.index({ flow: 1, createdAt: -1 });
schema.index({ status: 1, next_attempt_at: 1 });

export default mongoose.model('FacebookLeadEvent', schema);
