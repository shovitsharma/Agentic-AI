import mongoose from 'mongoose';

const recipientSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 120 },
  phone: { type: String, trim: true, maxlength: 30, default: '' },
  email: { type: String, trim: true, lowercase: true, maxlength: 200, required: true },
  business: { type: String, trim: true, maxlength: 160, default: '' },
}, { _id: false });

const itemSchema = new mongoose.Schema({
  description: { type: String, required: true, trim: true, maxlength: 300 },
  quantity: { type: Number, required: true, min: 1 },
  unitPricePaise: { type: Number, required: true, min: 0 },
  discountBps: { type: Number, default: 0, min: 0, max: 10000 },
  taxBps: { type: Number, default: 0, min: 0, max: 2800 },
  subtotalPaise: { type: Number, required: true, min: 0 },
  discountPaise: { type: Number, required: true, min: 0 },
  taxablePaise: { type: Number, required: true, min: 0 },
  taxPaise: { type: Number, required: true, min: 0 },
  totalPaise: { type: Number, required: true, min: 0 },
}, { _id: false });

const schema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  branchId: { type: mongoose.Schema.Types.ObjectId, ref: 'CaBranch', default: null, index: true },
  proposalNumber: { type: String, required: true, trim: true },
  financialYear: { type: String, required: true, trim: true },
  templateId: { type: mongoose.Schema.Types.ObjectId, ref: 'CaProposalTemplate', default: null },
  templateName: { type: String, trim: true, default: '' },
  leadId: { type: mongoose.Schema.Types.ObjectId, ref: 'CaLead', default: null },
  recipient: { type: recipientSchema, required: true },
  service: { type: String, required: true, trim: true, maxlength: 80 },
  scope: { type: String, required: true, trim: true, maxlength: 5000 },
  terms: { type: String, trim: true, maxlength: 5000, default: '' },
  items: { type: [itemSchema], required: true, validate: (rows) => rows.length > 0 && rows.length <= 50 },
  subtotalPaise: { type: Number, required: true, min: 0 },
  discountPaise: { type: Number, default: 0, min: 0 },
  taxablePaise: { type: Number, required: true, min: 0 },
  taxPaise: { type: Number, required: true, min: 0 },
  totalPaise: { type: Number, required: true, min: 0 },
  status: { type: String, enum: ['draft', 'sent', 'accepted', 'rejected', 'expired'], default: 'draft', index: true },
  deliveryStatus: { type: String, enum: ['idle', 'sending', 'sent', 'failed'], default: 'idle' },
  expiresAt: { type: Date, default: null },
  sentAt: { type: Date, default: null },
  acceptedAt: { type: Date, default: null },
  rejectedAt: { type: Date, default: null },
  acceptanceTokenHash: { type: String, trim: true, default: undefined, select: false },
  acceptanceStatus: { type: String, enum: ['pending', 'processing', 'completed', 'failed', 'rejected'], default: 'pending' },
  acceptanceStartedAt: { type: Date, default: null },
  responsePhone: { type: String, trim: true, default: '' },
  responseIp: { type: String, trim: true, maxlength: 80, default: '' },
  responseUserAgent: { type: String, trim: true, maxlength: 300, default: '' },
  acceptedClientId: { type: mongoose.Schema.Types.ObjectId, ref: 'CaClient', default: null },
  acceptedEngagementId: { type: mongoose.Schema.Types.ObjectId, ref: 'CaEngagement', default: null },
  acceptedInvoiceId: { type: mongoose.Schema.Types.ObjectId, ref: 'CaInvoice', default: null },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', default: null },
}, { timestamps: true });

schema.index({ owner: 1, proposalNumber: 1 }, { unique: true });
schema.index({ owner: 1, status: 1, createdAt: -1 });
schema.index({ acceptanceTokenHash: 1 }, { unique: true, sparse: true });

export default mongoose.model('CaProposal', schema);
