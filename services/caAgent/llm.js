import { createGeminiClient } from './gemini.js';
import { createGroqClient } from './groq.js';

/**
 * Tries each AI provider in order and returns the first answer.
 * Order: Gemini (preferred), then Groq. A provider with no key, or that errors, is skipped.
 * Providers all take the same provider-neutral conversation, so switching mid-turn is safe.
 */
export const createLlm = ({ providers = [createGeminiClient(), createGroqClient()] } = {}) => {
  let lastModel = null;
  return {
    get model() { return lastModel; },
    async generate(request) {
      let lastError;
      for (const provider of providers) {
        try {
          const response = await provider.generate(request);
          lastModel = `${provider.name || 'provider'}:${response.model || ''}`;
          return response;
        } catch (error) {
          lastError = error;
          console.warn(`[caAgent] ${provider.name || 'provider'} unavailable: ${error.message}`);
        }
      }
      throw lastError || new Error('No AI provider is configured');
    },
  };
};

// One shared instance, so the Gemini client remembers which model works instead of retrying every turn.
let shared = null;
export const defaultLlm = () => {
  if (!shared) shared = createLlm();
  return shared;
};
