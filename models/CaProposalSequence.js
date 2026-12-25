import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true },
  financialYear: { type: String, required: true, trim: true },
  nextNumber: { type: Number, default: 0, min: 0 },
}, { timestamps: true });

schema.index({ owner: 1, financialYear: 1 }, { unique: true });

export default mongoose.model('CaProposalSequence', schema);
