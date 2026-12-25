import mongoose from 'mongoose';

const itemSchema = new mongoose.Schema({
  description: { type: String, required: true, trim: true, maxlength: 300 },
  quantity: { type: Number, required: true, min: 1, max: 10000 },
  unitPricePaise: { type: Number, required: true, min: 0, max: 1000000000 },
  discountBps: { type: Number, default: 0, min: 0, max: 10000 },
  taxBps: { type: Number, default: 0, min: 0, max: 2800 },
  subtotalPaise: { type: Number, required: true, min: 0 },
  discountPaise: { type: Number, required: true, min: 0 },
  taxablePaise: { type: Number, required: true, min: 0 },
  taxPaise: { type: Number, required: true, min: 0 },
  totalPaise: { type: Number, required: true, min: 0 },
}, { _id: false });

const invoiceSchema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  branchId: { type: mongoose.Schema.Types.ObjectId, ref: 'CaBranch', default: null, index: true },
  client: { type: mongoose.Schema.Types.ObjectId, ref: 'CaClient', required: true, index: true },
  engagementId: { type: mongoose.Schema.Types.ObjectId, ref: 'CaEngagement', default: null },
  recurringInvoice: { type: mongoose.Schema.Types.ObjectId, ref: 'CaRecurringInvoice', default: null, index: true },
  recurringPeriod: { type: String, trim: true, default: '' },
  acceptedProposal: { type: mongoose.Schema.Types.ObjectId, ref: 'CaProposal', default: null },
  invoiceNumber: { type: String, required: true, trim: true },
  financialYear: { type: String, required: true, trim: true },
  currency: { type: String, enum: ['INR'], default: 'INR' },
  items: { type: [itemSchema], required: true, validate: (items) => items.length > 0 && items.length <= 50 },
  subtotalPaise: { type: Number, required: true, min: 0 },
  discountPaise: { type: Number, default: 0, min: 0 },
  taxablePaise: { type: Number, required: true, min: 0 },
  taxPaise: { type: Number, required: true, min: 0 },
  totalPaise: { type: Number, required: true, min: 0 },
  paidPaise: { type: Number, default: 0, min: 0 },
  status: { type: String, enum: ['draft', 'sent', 'partially_paid', 'paid', 'overdue', 'cancelled'], default: 'draft', index: true },
  deliveryStatus: { type: String, enum: ['idle', 'sending', 'sent', 'failed'], default: 'idle' },
  issuedAt: { type: Date, default: null },
  sentAt: { type: Date, default: null },
  dueAt: { type: Date, default: null, index: true },
  notes: { type: String, default: '', trim: true, maxlength: 3000 },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', default: null },
}, { timestamps: true });

invoiceSchema.index({ owner: 1, invoiceNumber: 1 }, { unique: true });
invoiceSchema.index({ owner: 1, client: 1, createdAt: -1 });
invoiceSchema.index({ owner: 1, branchId: 1, createdAt: -1 });
invoiceSchema.index({ recurringInvoice: 1, recurringPeriod: 1 }, { unique: true, partialFilterExpression: { recurringInvoice: { $type: 'objectId' } } });
invoiceSchema.index({ acceptedProposal: 1 }, { name: 'acceptedProposal_unique', unique: true, partialFilterExpression: { acceptedProposal: { $type: 'objectId' } } });

export default mongoose.model('CaInvoice', invoiceSchema);
