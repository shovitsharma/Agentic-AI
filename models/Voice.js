import mongoose from "mongoose";

const VoiceSchema = new mongoose.Schema({
  voices: {
    type: [String],
    required: true
  }
}, { timestamps: true });

export default mongoose.model('Voice', VoiceSchema);
