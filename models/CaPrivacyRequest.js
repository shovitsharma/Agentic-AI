import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  client: { type: mongoose.Schema.Types.ObjectId, ref: 'CaClient', required: true, index: true },
  type: { type: String, enum: ['export', 'erasure'], required: true },
  status: { type: String, enum: ['requested', 'under_review', 'completed', 'rejected'], default: 'requested', index: true },
  requestedBy: { type: String, enum: ['client_portal', 'workspace'], required: true },
  details: { type: String, trim: true, maxlength: 1000, default: '' },
  resolution: { type: String, trim: true, maxlength: 1000, default: '' },
  reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', default: null },
  reviewedAt: { type: Date, default: null },
}, { timestamps: true });

schema.index({ owner: 1, client: 1, type: 1, status: 1, createdAt: -1 });
export default mongoose.model('CaPrivacyRequest', schema);
