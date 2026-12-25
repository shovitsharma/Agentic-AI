import mongoose from "mongoose";

const ConfigSchema = new mongoose.Schema({
  owner: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  llms: [{
    provider: {
      type: String,
      required: true,
      trim: true
    },
    api_key: {
      type: String,
      required: true,
      trim: true
    }
  }],
  stts: [{
    provider: {
      type: String,
      required: true,
      trim: true
    },
    api_key: {
      type: String,
      required: true,
      trim: true
    }
  }],
  ttss: [{
    provider: {
      type: String,
      required: true,
      trim: true,
      default: 'google'
    },
    language: {
      type: String,
      trim: true
    },
    api_key: {
      type: mongoose.Schema.Types.Mixed,
      required: true
    }
  }],
  realtimeapis: [{
    provider: {
      type: String,
      required: true,
      trim: true
    },
    language: {
      type: String,
      trim: true
    },
    api_key: {
      type: String,
      required: true,
      trim: true
    }
  }],
  // Workspace-wide provider defaults. Flows inherit these unless pinned
  // (global_settings.<section>.inherit === false). Missing sections fall
  // back to the safe builtin in the python resolver.
  defaults: {
    llm: {
      provider: { type: String, trim: true, default: 'google' },
      model: { type: String, trim: true, default: 'gemini-2.5-flash' },
    },
    stt: {
      provider: { type: String, trim: true, default: 'deepgram' },
      model: { type: String, trim: true, default: 'nova-3' },
      language: { type: String, trim: true, default: 'te' },
    },
    tts: {
      provider: { type: String, trim: true, default: 'sarvam' },
      model: { type: String, trim: true, default: 'bulbul:v4-flash' },
      language: { type: String, trim: true, default: 'te-IN' },
      voice: { type: String, trim: true, default: 'kavitha_te_conversation' },
    },
  },
}, { timestamps: true });

const Config = mongoose.model('Config', ConfigSchema);

export default Config;