// Shared Google Gemini access. The workspace already stores a paid Google key
// (the same one the voice agent uses) in ProviderConfig, so callers look it up
// here instead of each keeping a private copy.
import axios from 'axios';
import Config from '../models/ProviderConfig.js';
import providerConfigController from '../controllers/providerConfigController.js';
import { WORKSPACE_CONFIG_ID } from '../utils/providerDefaults.js';

const KEY_TTL_MS = 10 * 60 * 1000;
let keyCache = { key: null, at: 0 };

export const getGoogleApiKey = async () => {
  const envKey = String(process.env.GEMINI_API_KEY || '').trim();
  if (envKey) return envKey;
  if (Date.now() - keyCache.at < KEY_TTL_MS) return keyCache.key;

  let key = null;
  try {
    const config = await Config.findById(WORKSPACE_CONFIG_ID).lean();
    const entry = (config?.llms || []).find((l) => String(l.provider || '').toLowerCase() === 'google' && l.api_key);
    if (entry) key = providerConfigController._decryptApiKey(entry.api_key);
  } catch (error) {
    console.warn('[googleAi] key lookup failed:', error.message);
  }

  keyCache = { key, at: Date.now() };
  return key;
};

// Returns the concatenated text of the first candidate, or null when the
// provider has no key / no usable answer.
export const geminiGenerateText = async ({ model, systemInstruction, parts, temperature = 0.2, maxOutputTokens = 800, timeout = 25000, responseMimeType = 'application/json' }) => {
  const key = await getGoogleApiKey();
  if (!key) return null;
  const response = await axios.post(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`,
    {
      ...(systemInstruction ? { systemInstruction: { parts: [{ text: systemInstruction }] } } : {}),
      contents: [{ role: 'user', parts }],
      generationConfig: {
        temperature,
        maxOutputTokens,
        responseMimeType,
        // 2.5+ models spend output budget on hidden reasoning unless told not to.
        thinkingConfig: { thinkingBudget: 0 },
      },
    },
    { timeout },
  );
  const outParts = response.data?.candidates?.[0]?.content?.parts || [];
  const text = outParts.map((part) => part.text || '').join('').trim();
  return text || null;
};
