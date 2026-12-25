import axios from 'axios';
import { getGoogleApiKey } from '../googleAi.js';

// Thin adapter around Gemini's native function calling (generateContent with tools).
//
// Why the raw model message is kept: Gemini 3 models attach "thought signatures" to function-call
// parts and require them to be sent back unchanged on the next turn. So the conversation history
// stores the model's content exactly as received.

const DEFAULT_MODELS = ['gemini-3.8-flash', 'gemini-3.5-flash', 'gemini-2.5-flash'];

export const configuredModels = (env = process.env) => {
  const preferred = String(env.CA_AGENT_MODEL || '').trim();
  const rest = DEFAULT_MODELS.filter((model) => model !== preferred);
  return preferred ? [preferred, ...rest] : DEFAULT_MODELS;
};

// The agent keeps the conversation in a provider-neutral shape (user / assistant / tool turns).
// This converts it to Gemini's format. A Gemini model message is replayed exactly as received, because
// Gemini 3 requires its thought signatures to come back unchanged.
export const toGeminiContents = (turns = []) => {
  const contents = [];
  for (const turn of turns) {
    if (turn.role === 'user') {
      contents.push({ role: 'user', parts: [{ text: turn.text }] });
    } else if (turn.role === 'assistant') {
      if (turn.raw?.provider === 'gemini' && turn.raw.content) {
        contents.push(turn.raw.content);
      } else {
        const parts = [];
        if (turn.text) parts.push({ text: turn.text });
        for (const call of turn.toolCalls || []) parts.push({ functionCall: { name: call.name, args: call.args || {} } });
        if (parts.length) contents.push({ role: 'model', parts });
      }
    } else if (turn.role === 'tool') {
      contents.push({
        role: 'user',
        parts: (turn.results || []).map((r) => ({ functionResponse: { name: r.name, response: { result: r.result ?? null } } })),
      });
    }
  }
  return contents;
};

export const buildGeminiRequest = ({ system, contents, tools = [], temperature = 0.2, maxOutputTokens = 4096 }) => ({
  systemInstruction: { parts: [{ text: system }] },
  contents,
  ...(tools.length
    ? { tools: [{ functionDeclarations: tools }], toolConfig: { functionCallingConfig: { mode: 'AUTO' } } }
    : {}),
  generationConfig: { temperature, maxOutputTokens },
});

export const parseGeminiResponse = (data) => {
  const candidate = data?.candidates?.[0];
  const content = candidate?.content || null;
  const parts = content?.parts || [];
  const calls = parts
    .filter((part) => part.functionCall && part.functionCall.name)
    .map((part) => ({ name: part.functionCall.name, args: part.functionCall.args || {}, id: part.functionCall.id }));
  // Skip "thought" parts; only the visible answer is returned to the user.
  const text = parts
    .filter((part) => typeof part.text === 'string' && !part.thought)
    .map((part) => part.text)
    .join('')
    .trim();
  return {
    // Keep the model's message exactly as it came (including thought signatures) for the next round.
    content: content ? { role: 'model', parts } : null,
    calls,
    text,
    finishReason: candidate?.finishReason || null,
    blockReason: data?.promptFeedback?.blockReason || null,
  };
};

const isModelUnavailable = (error) => {
  const status = error?.response?.status;
  const message = String(error?.response?.data?.error?.message || error?.message || '').toLowerCase();
  return status === 404 || message.includes('is not found') || message.includes('not supported for generatecontent');
};

const defaultPost = (url, body, timeout) => axios.post(url, body, { timeout, headers: { 'Content-Type': 'application/json' } });

/**
 * Creates the model client used by the agent loop.
 * `post` and `getKey` can be replaced in tests so no network is needed.
 */
export const createGeminiClient = ({ post = defaultPost, getKey = getGoogleApiKey, models = configuredModels() } = {}) => {
  let workingIndex = 0; // remember the model that last worked so later turns don't retry unavailable ones

  return {
    get model() { return models[workingIndex]; },
    name: 'gemini',
    async generate({ system, turns = [], tools, temperature, maxOutputTokens, timeoutMs = 20000 }) {
      const key = await getKey();
      if (!key) throw new Error('No Gemini API key is configured');
      const body = buildGeminiRequest({ system, contents: toGeminiContents(turns), tools, temperature, maxOutputTokens });

      let lastError;
      for (let i = workingIndex; i < models.length; i += 1) {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${models[i]}:generateContent?key=${key}`;
        try {
          const response = await post(url, body, timeoutMs);
          workingIndex = i;
          const parsed = parseGeminiResponse(response.data);
          if (parsed.blockReason && !parsed.text && !parsed.calls.length) {
            throw new Error(`The model blocked the request (${parsed.blockReason})`);
          }
          return {
            text: parsed.text,
            calls: parsed.calls,
            raw: parsed.content ? { provider: 'gemini', content: parsed.content } : null,
            model: models[i],
          };
        } catch (error) {
          lastError = error;
          if (isModelUnavailable(error) && i < models.length - 1) {
            console.warn(`[caAgent] model ${models[i]} unavailable, trying ${models[i + 1]}`);
            continue;
          }
          break;
        }
      }
      // Never include the URL (it contains the API key) in what gets logged or thrown.
      const detail = lastError?.response?.data?.error?.message || lastError?.message || 'unknown error';
      throw new Error(`Gemini request failed: ${String(detail).slice(0, 300)}`);
    },
  };
};
