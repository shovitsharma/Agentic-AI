import mongoose from 'mongoose';

const caLeadSchema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  branchId: { type: mongoose.Schema.Types.ObjectId, ref: 'CaBranch', default: null, index: true },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  phone: { type: String, required: true, trim: true, maxlength: 20 },
  email: { type: String, trim: true, lowercase: true, maxlength: 200, default: '' },
  business: { type: String, trim: true, maxlength: 160, default: '' },
  source: {
    type: String,
    enum: ['website', 'whatsapp', 'referral', 'walk_in', 'call', 'manual', 'other'],
    default: 'manual',
    index: true,
  },
  requirement: { type: String, trim: true, maxlength: 500, default: '' },
  followUpAt: { type: Date, default: null, index: true },
  assignedEmployeeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', default: null, index: true },
  status: {
    type: String,
    enum: ['new', 'contacted', 'qualified', 'proposal', 'converted', 'lost'],
    default: 'new',
    index: true,
  },
  notes: { type: String, trim: true, maxlength: 2000, default: '' },
  consentAt: { type: Date, default: null },
  convertedClientId: { type: mongoose.Schema.Types.ObjectId, ref: 'CaClient', default: null },
  convertedAt: { type: Date, default: null },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', default: null },
  archivedAt: { type: Date, default: null, index: true },
}, { timestamps: true });

caLeadSchema.index({ owner: 1, status: 1, followUpAt: 1 });
caLeadSchema.index({ owner: 1, assignedEmployeeId: 1, status: 1 });
caLeadSchema.index({ owner: 1, branchId: 1, archivedAt: 1, status: 1, followUpAt: 1 });
caLeadSchema.index({ owner: 1, phone: 1 });

export default mongoose.model('CaLead', caLeadSchema);
