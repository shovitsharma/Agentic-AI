import mongoose from "mongoose";
const Schema = mongoose.Schema;

// TTS API Key Schema
const TTSApiKeySchema = new Schema({
  type: String,
  project_id: String,
  private_key_id: String,
  private_key: String,
  client_email: String,
  client_id: String,
  auth_uri: String,
  token_uri: String,
  auth_provider_x509_cert_url: String,
  client_x509_cert_url: String,
  universe_domain: String
}, { _id: false, strict: false });

// TTS Schema
const TTSSchema = new Schema({
  provider: { type: String },
  model: { type: String },
  language: { type: String },
  api_key: {
    type: Schema.Types.Mixed, // Supports both string and object (e.g., TTSApiKeySchema)

  }, 
  voice:{type:String},
  instructions:{type:String},
  sample_rate:{type:Number},
  // inherit === false pins this flow to its explicit values; otherwise the
  // workspace provider default wins at call time (see providerDefaults.js).
  inherit:{type:Boolean}
}, { _id: false });

// LLM Schema
const LLMSchema = new Schema({
  provider: { type: String },
  model: { type: String, },
  api_key: { type: String },
  inherit:{type:Boolean}
}, { _id: false });

// STT Schema
const STTSchema = new Schema({
  provider: { type: String, },
  model: { type: String, },
  language: { type: String, },
  api_key: { type: String, },
  inherit:{type:Boolean}
}, { _id: false });

// Realtime API Schema
const RealtimeAPISchema = new Schema({
  provider: { type: String },
  model: { type: String },
  language: { type: String },
  voice: { type: String },
  instructions: { type: String },
  api_key: { type: String },
  thinking_budget: { type: Number, default: 0 },
  temperature: { type: Number, default: 0.7 },
  vad_config: { type: Schema.Types.Mixed }
}, { _id: false });

const ReminderFrequencySchema = new Schema({
  interval_seconds: { type: Number, default: 10 },
  repeat_times: { type: Number, default: 1 }
}, { _id: false });

const PronunciationGuidanceSchema = new Schema({
  enabled: { type: Boolean, default: true },
  dictionary: { type: Object, default: {} }
}, { _id: false });



const SpeechSettingsSchema = new Schema({
  vad_min_speech_duration: { type: Number, default: 0.12 },
  vad_min_silence_duration: { type: Number, default: 0.35 },
  vad_prefix_padding_duration: { type: Number, default: 0.3 },
  vad_max_buffered_speech: { type: Number, min: 1, max: 100, default: 60 },
  vad_activation_threshold: { type: Number, default: 0.6 },
  vad_sample_rate: { type: Number, enum: [8000, 16000], default: 8000 },
  vad_force_cpu: { type: Boolean, default: true }
}, { _id: false });

const VoicemailDetectionSchema = new Schema({
  enabled: { type: Boolean, default: true },
  action_on_detection: { type: String, default: "leave_voicemail" },
  message: { type: String, default: "" },
  detection_duration_seconds: { type: Number, default: 30 }
}, { _id: false });

const EndCallOnSilenceSchema = new Schema({
  initial_timeout_seconds: { type: Number, default: 15 },
  warning_timeout_seconds: { type: Number, default: 10 }
}, { _id: false });


// Call Settings Schema
const CallSettingsSchema = new Schema({
  end_call_on_silence: { type: EndCallOnSilenceSchema, default: { initial_timeout_seconds: 15, warning_timeout_seconds: 10 } },
  call_hold_detector: { type: Boolean, default: false },
  transfer_to_human: { type: Boolean, default: false },
  call_transfer_number:{type:String},
  detected_answering_machine: { type: Boolean, default: false },
  block_initial_interruption: { type: Boolean, default: false },
  max_call_duration_minutes: { type: Number, default: 2 }
}, { _id: false });

const BackgroundAudioSchema = new Schema({
  enabled: { type: Boolean, default: false },
  ambient_volume: { type: Number, default: 0.8 },
  thinking_volume: { type: Number, default: 0.2 }
}, { _id: false });

// Global Settings Schema
const GlobalSettingsSchema = new Schema({
  vector_store_id: { type: String, default: "" },
  global_prompt: { type: String, default: "" },
  // Behavioral boundaries taught via Train — injected verbatim every turn.
  agent_rules: { type: [String], default: [] },
  // Structured business facts taught via Train. These are available to the
  // runtime knowledge tool even when no external vector store is configured.
  training_facts: { type: [String], default: [] },
  llm: { type: LLMSchema, required: false },
  stt: { type: STTSchema, required: false },
  tts: { type: TTSSchema, required: false },
  realtime: { type: RealtimeAPISchema, required: false },
  temperature: { type: Number, default: 0.7 },
  speech_settings: { type: SpeechSettingsSchema, default: () => ({}) },
  call_settings: { type: CallSettingsSchema, default: () => ({}) },
  background_audio: { type: BackgroundAudioSchema, default: () => ({}) },
  timeout_seconds: { type: Number, default: 20 }
}, { _id: false });

const RouteSchema = new Schema({
  condition: { type: String, default: "" },
  next_node: { type: String, required: true },
  tool_name: { type: String, required: true }
}, { _id: false });

const PositionSchema = new Schema({
  x: { type: Number, required: true },
  y: { type: Number, required: true }
}, { _id: false });

const MeasuredSchema = new Schema({
  width: { type: Number, required: true },
  height: { type: Number, required: true }
}, { _id: false });

const CustomFunctionSchema = new Schema({
  name: { type: String, required: true },
  description: { type: String },
  code: { type: String }
}, { _id: false });

const DataSchema = new Schema({
  label: { type: String, required: true },
  type: { type: String, required: true },
  content: { type: String },
  prompt: { type: String },
  mode: { type: String },
  routes: { type: [RouteSchema], default: [] },
  globalNode: { type: Boolean, default: false },
  node_id: { type: String },
  static_sentence: { type: String, default: "" },
  selected: { type: Boolean, default: false },
  dragging: { type: Boolean, default: false },
  detected_answering_machine: { type: Boolean, default: false },
  is_end_node: { type: Boolean, default: false },
  custom_function: { type: CustomFunctionSchema }
}, { _id: false, strict: false });

const EdgesSchema = new Schema({
  id: { type: String, required: true },
  source: { type: String, required: true },
  target: { type: String, required: true },
  sourceHandle: { type: String }
}, { _id: false });

const NodeSchema = new Schema({
  id: { type: String, required: true },
  type: { type: String, required: true },
  position: { type: PositionSchema, required: true },
  data: { type: DataSchema, required: true },
  measured: { type: MeasuredSchema, required: false }
}, { _id: false });

const FlowSchema = new Schema({
  user_id: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  flow_id: { type: String, required: true },
  flow_type: { type: String },
  production: { type: Boolean, default: false },
  paused: { type: Boolean, default: false },
  outbound_mode: { type: String, enum: ['conversational', 'static'], default: 'conversational' },
  static_flow: { type: Schema.Types.Mixed, default: () => ({ version: 1, steps: [] }) },
  role: { type: String, default: "" },
  entry_node: { type: String },
  custom_functions: { type: [CustomFunctionSchema] },
  global_settings: { type: GlobalSettingsSchema, required: true },
  nodes: { type: [NodeSchema] },
  edges: { type: [EdgesSchema] },
  campaignNames: { type: [String] },
  phone_number: { type: String, default: "" },
  sip_trunk_id: { type: String, default: "" },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now }
});

FlowSchema.index({ 'custom_functions.name': 1 }, { sparse: true });
FlowSchema.index({ 'nodes.data.custom_function.name': 1 }, { sparse: true });

NodeSchema.pre('validate', function (next) {
  if (this.data && this.data.custom_function && this.type !== 'function' && this.data.type !== 'function') {
    this.invalidate('data.custom_function', 'custom_function is only allowed on nodes with type "function"');
  }
  next();
});

const Flow = mongoose.model("Flow", FlowSchema);

export default Flow;
