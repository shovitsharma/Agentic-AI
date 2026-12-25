// Voice-billing tier derivation (single source of truth; FE mirrors this
// table in src/lib/voiceTiers.ts — keep both in sync).
// Derived from the flow's TTS provider (realtime provider when the flow is
// realtime-only). Unknown/absent providers fall back to standard.
const TIERS = {
  value: ['deepgram', 'sarvam', 'lemonfox'],
  standard: ['openai', 'google', 'speechify'],
  premium: ['cartesia', 'elevenlabs'],
};

const providerTier = (provider) => {
  const p = String(provider || '').toLowerCase().trim();
  if (TIERS.premium.includes(p)) return 'premium';
  if (TIERS.value.includes(p)) return 'value';
  return 'standard';
};

const tierForFlow = (flow) => {
  if (flow?.outbound_mode === 'static') return 'static';
  const gs = flow?.global_settings || {};
  const ttsProvider = gs?.tts?.provider;
  if (ttsProvider) return providerTier(ttsProvider);
  const rtProvider = gs?.realtime?.provider;
  if (rtProvider) return providerTier(rtProvider);
  return 'standard';
};

export { TIERS, providerTier, tierForFlow };
export default tierForFlow;
