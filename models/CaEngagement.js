import mongoose from 'mongoose';

const checklistEntrySchema = new mongoose.Schema({
  docType: { type: String, required: true, trim: true },
  // required → requested → sent, or waived. Received/verified/rejected are
  // derived from the stored document so the file stays the source of truth.
  status: { type: String, enum: ['required', 'requested', 'sent', 'waived'], default: 'required' },
  note: { type: String, trim: true, maxlength: 300, default: '' },
  requestedAt: { type: Date, default: null },
  requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', default: null },
  waivedAt: { type: Date, default: null },
  waivedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', default: null },
  custom: { type: Boolean, default: false },
}, { timestamps: true, _id: true });

const caEngagementSchema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  branchId: { type: mongoose.Schema.Types.ObjectId, ref: 'CaBranch', default: null, index: true },
  client: { type: mongoose.Schema.Types.ObjectId, ref: 'CaClient', required: true, index: true },
  acceptedProposal: { type: mongoose.Schema.Types.ObjectId, ref: 'CaProposal', default: null },
  service: { type: String, required: true, trim: true, maxlength: 80 },
  financialYear: { type: String, required: true, trim: true, maxlength: 9 },
  status: { type: String, enum: ['active', 'on_hold', 'completed'], default: 'active', index: true },
  assignedEmployeeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', default: null },
  requiredDocs: { type: [String], default: [] },
  docChecklist: { type: [checklistEntrySchema], default: [] },
  // Service tenure chosen at onboarding (1, 3, 6 or 12 months). Null keeps
  // existing engagements that predate the field unchanged.
  tenureMonths: { type: Number, default: null, min: 1, max: 60 },
  // Service price in paise (₹1 = 100 paise) for this engagement/client.
  // Defaults to the service default price in CaSettings if not explicitly provided at onboarding.
  pricePaise: { type: Number, min: 0, max: 100_000_000, default: null },
  filingConfig: {
    scheme: { type: String, trim: true, default: '' },
    category: { type: String, trim: true, default: '' },
    gstr1Day: { type: Number, min: 1, max: 31, default: null },
    gstr3bDay: { type: Number, min: 1, max: 31, default: null },
    filingDay: { type: Number, min: 1, max: 31, default: null },
    targetFilingDate: { type: Date, default: null },
    notes: { type: String, trim: true, default: '' },
  },
  notes: { type: String, trim: true, maxlength: 1000, default: '' },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', default: null },
  archivedAt: { type: Date, default: null, index: true },
}, { timestamps: true });

caEngagementSchema.index({ owner: 1, client: 1, archivedAt: 1 });
caEngagementSchema.index({ owner: 1, service: 1, financialYear: 1 });
caEngagementSchema.index({ acceptedProposal: 1 }, { name: 'acceptedProposal_unique', unique: true, partialFilterExpression: { acceptedProposal: { $type: 'objectId' } } });

export default mongoose.model('CaEngagement', caEngagementSchema);
