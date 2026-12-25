import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  name: { type: String, required: true, trim: true, maxlength: 80 },
  prefix: { type: String, required: true, index: true },
  tokenHash: { type: String, required: true, unique: true },
  scopes: { type: [{ type: String, enum: ['clients.read', 'documents.read', 'invoices.read'] }], default: [] },
  branchId: { type: mongoose.Schema.Types.ObjectId, ref: 'CaBranch', default: null },
  expiresAt: { type: Date, default: null },
  revokedAt: { type: Date, default: null },
  lastUsedAt: { type: Date, default: null },
}, { timestamps: true });

export default mongoose.model('CaApiKey', schema);
