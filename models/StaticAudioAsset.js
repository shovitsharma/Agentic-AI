import mongoose from 'mongoose';

const staticAudioAssetSchema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'Users', required: true, index: true },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  publicId: { type: String, required: true, unique: true },
  version: { type: Number, required: true },
  format: { type: String, required: true },
  mimeType: { type: String, required: true },
  sizeBytes: { type: Number, required: true, min: 1 },
  durationSeconds: { type: Number, required: true, min: 0 },
  checksum: { type: String, required: true },
  status: { type: String, enum: ['ready', 'archived', 'failed'], default: 'ready', index: true },
}, { timestamps: true });

staticAudioAssetSchema.index({ owner: 1, status: 1, createdAt: -1 });

export default mongoose.model('StaticAudioAsset', staticAudioAssetSchema);
