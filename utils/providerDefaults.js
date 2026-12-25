// Workspace-default provider resolution — JS mirror of agent-python
// app/utils/provider_registry.py. Keep both in sync: dry-run previews here
// must match what the python voice service resolves at call time.
//
// Resolution per section: explicit pin (inherit === false + known provider)
// -> workspace default -> safe builtin. Voices fall back to the resolved
// provider's default with a flag instead of breaking the call.
const SAFE_DEFAULTS = {
  llm: { provider: 'google', model: 'gemini-2.5-flash' },
  stt: { provider: 'deepgram', model: 'nova-3', language: 'te' },
  tts: {
    provider: 'sarvam',
    model: 'bulbul:v4-flash',
    language: 'te-IN',
    voice: 'kavitha_te_conversation',
  },
};

const KNOWN = {
  llm: ['google', 'groq', 'openai'],
  stt: ['deepgram', 'sarvam', 'google', 'openai'],
  tts: ['sarvam', 'cartesia', 'deepgram', 'lemonfox', 'speechify', 'google', 'openai'],
};

// Enforced models (repair): any other model for these providers is rewritten.
const REPAIR_MODEL = {
  'llm:google': 'gemini-2.5-flash',
  'stt:deepgram': 'nova-3',
  'tts:sarvam': 'bulbul:v4-flash',
  'tts:cartesia': 'sonic-3.5',
};

const SARVAM_PERSONA_RE = /^[a-z]+_(hi|en|enhi|bn|gu|kn|mr|pa|ta|te)_[a-z_]+$/;
const WORKSPACE_CONFIG_ID = '6a8ea67d0e7837d26e3742e3';

const effectiveDefaults = (stored) => {
  const out = JSON.parse(JSON.stringify(SAFE_DEFAULTS));
  for (const section of Object.keys(SAFE_DEFAULTS)) {
    const part = stored?.[section];
    if (part && typeof part === 'object' && KNOWN[section].includes(String(part.provider || '').toLowerCase())) {
      for (const key of ['provider', 'model', 'language', 'voice']) {
        if (part[key]) out[section][key] = part[key];
      }
    }
  }
  return out;
};

const voiceCompatible = (provider, voice) => {
  if (!voice || !String(voice).trim()) return false;
  if (String(provider).toLowerCase() === 'sarvam') return SARVAM_PERSONA_RE.test(String(voice).trim());
  return true;
};

const defaultVoice = (provider, language) => {
  if (String(provider).toLowerCase() === 'sarvam') {
    if (String(language || '').split('-')[0].toLowerCase() === 'te') return 'kavitha_te_conversation';
    return 'shubh_enhi_ads';
  }
  if (String(provider).toLowerCase() === 'cartesia') return '56e35e2d-6eb6-4226-ab8b-9776515a7094';
  return null;
};

// Resolve one flow's tts under the given workspace defaults. Returns
// { provider, model, language, voice, flags[] }. Flags mark fallbacks.
const resolveFlowTts = (flowTts, defaults) => {
  const flags = [];
  const exp = flowTts || {};
  if (exp.inherit === false && KNOWN.tts.includes(String(exp.provider || '').toLowerCase())) {
    const provider = String(exp.provider).toLowerCase();
    const repair = REPAIR_MODEL[`tts:${provider}`];
    const model = repair || exp.model || defaults.tts.model;
    let voice = exp.voice || null;
    if (!voiceCompatible(provider, voice)) {
      if (voice) flags.push(`voice-incompatible:${voice}`);
      voice = defaults.tts.voice || defaultVoice(provider, exp.language || defaults.tts.language);
    }
    return { provider, model, language: exp.language || defaults.tts.language, voice, flags };
  }
  if (exp.inherit === false) flags.push(`unknown-provider:${exp.provider}`);
  const provider = defaults.tts.provider;
  const repair = REPAIR_MODEL[`tts:${provider}`];
  const voice = exp.voice && voiceCompatible(provider, exp.voice)
    ? exp.voice
    : (defaults.tts.voice || defaultVoice(provider, defaults.tts.language));
  if (exp.voice && exp.voice !== voice) flags.push(`voice-incompatible:${exp.voice}`);
  return { provider, model: repair || defaults.tts.model, language: defaults.tts.language, voice, flags };
};

export {
  SAFE_DEFAULTS,
  KNOWN,
  REPAIR_MODEL,
  WORKSPACE_CONFIG_ID,
  effectiveDefaults,
  voiceCompatible,
  defaultVoice,
  resolveFlowTts,
};
export default resolveFlowTts;
