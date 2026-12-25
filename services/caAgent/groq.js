import axios from 'axios';

// Groq speaks the OpenAI chat-completions format, including function calling. This lets the agent
// work (with the same tools and rules) when no Gemini key is configured, or when Gemini is down.

export const toOpenAITools = (declarations = []) => declarations.map((d) => ({
  type: 'function',
  function: { name: d.name, description: d.description, parameters: d.parameters },
}));

export const toOpenAIMessages = (system, turns = []) => {
  const messages = [{ role: 'system', content: system }];
  for (const turn of turns) {
    if (turn.role === 'user') {
      messages.push({ role: 'user', content: turn.text });
    } else if (turn.role === 'assistant') {
      const calls = turn.toolCalls || [];
      messages.push({
        role: 'assistant',
        content: turn.text || null,
        ...(calls.length
          ? { tool_calls: calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args || {}) } })) }
          : {}),
      });
    } else if (turn.role === 'tool') {
      for (const r of turn.results || []) messages.push({ role: 'tool', tool_call_id: r.id, content: JSON.stringify(r.result ?? null) });
    }
  }
  return messages;
};

const parseArgs = (raw) => {
  if (raw && typeof raw === 'object') return raw;
  try { return JSON.parse(raw || '{}') || {}; } catch { return {}; }
};

export const parseOpenAIResponse = (data) => {
  const message = data?.choices?.[0]?.message || {};
  const calls = (message.tool_calls || [])
    .filter((c) => c?.function?.name)
    .map((c) => ({ id: c.id, name: c.function.name, args: parseArgs(c.function.arguments) }));
  // Some models return their reasoning inline; only the visible answer is kept.
  const text = typeof message.content === 'string' ? message.content.replace(/<think>[\s\S]*?<\/think>/gi, '').trim() : '';
  return { text, calls, raw: { provider: 'groq' }, finishReason: data?.choices?.[0]?.finish_reason || null };
};

const defaultPost = (url, body, { timeout, key }) => axios.post(url, body, { timeout, headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' } });

export const createGroqClient = ({
  post = defaultPost,
  getKey = async () => process.env.GROQ_API_KEY,
  model = process.env.GROQ_AGENT_MODEL || process.env.GROQ_MODEL || 'openai/gpt-oss-120b',
  baseUrl = process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1',
} = {}) => ({
  name: 'groq',
  async generate({ system, turns = [], tools = [], temperature = 0.2, maxOutputTokens = 4096, timeoutMs = 20000 }) {
    const key = await getKey();
    if (!key) throw new Error('No Groq API key is configured');
    const body = {
      model,
      messages: toOpenAIMessages(system, turns),
      temperature,
      max_tokens: maxOutputTokens,
      ...(tools.length ? { tools: toOpenAITools(tools), tool_choice: 'auto' } : {}),
    };
    try {
      const response = await post(`${baseUrl}/chat/completions`, body, { timeout: timeoutMs, key });
      return { ...parseOpenAIResponse(response.data), model: response.data?.model || model };
    } catch (error) {
      const detail = error?.response?.data?.error?.message || error?.message || 'unknown error';
      throw new Error(`Groq request failed: ${String(detail).slice(0, 300)}`);
    }
  },
});
