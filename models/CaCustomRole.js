import mongoose from 'mongoose';

export const CA_CUSTOM_PERMISSIONS = ['clients.read_all', 'leads.read_all', 'tasks.read_all', 'finance.manage', 'reports.read'];
const schema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  name: { type: String, required: true, trim: true, maxlength: 60 },
  description: { type: String, trim: true, maxlength: 240, default: '' },
  permissions: { type: [{ type: String, enum: CA_CUSTOM_PERMISSIONS }], default: [] },
  approvalLimitPaise: { type: Number, min: 0, default: null },
  active: { type: Boolean, default: true },
}, { timestamps: true });
schema.index({ owner: 1, name: 1 }, { unique: true });
export default mongoose.model('CaCustomRole', schema);
