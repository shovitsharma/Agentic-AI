import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  name: { type: String, required: true, trim: true, maxlength: 80 },
  code: { type: String, required: true, trim: true, uppercase: true, maxlength: 16 },
  active: { type: Boolean, default: true },
}, { timestamps: true });

schema.index({ owner: 1, code: 1 }, { unique: true });
export default mongoose.model('CaBranch', schema);
