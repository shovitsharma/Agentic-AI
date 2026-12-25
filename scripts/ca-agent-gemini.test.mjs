import test from 'node:test';
import assert from 'node:assert/strict';
import { buildGeminiRequest, configuredModels, createGeminiClient, parseGeminiResponse, toGeminiContents } from '../services/caAgent/gemini.js';

const toolCallResponse = {
  candidates: [{
    finishReason: 'STOP',
    content: {
      role: 'model',
      parts: [
        { thought: true, text: 'internal reasoning' },
        { functionCall: { name: 'find_clients', args: { text: 'Kiran' } }, thoughtSignature: 'SIG-ABC' },
      ],
    },
  }],
};
const textResponse = { candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'Yes, it was received.' }] } }] };

test('requests carry the system prompt, history, tools and tool mode', () => {
  const body = buildGeminiRequest({ system: 'SYS', contents: [{ role: 'user', parts: [{ text: 'hi' }] }], tools: [{ name: 'find_clients', description: 'd', parameters: { type: 'object', properties: {} } }] });
  assert.equal(body.systemInstruction.parts[0].text, 'SYS');
  assert.equal(body.contents.length, 1);
  assert.equal(body.tools[0].functionDeclarations[0].name, 'find_clients');
  assert.equal(body.toolConfig.functionCallingConfig.mode, 'AUTO');
  assert.equal(buildGeminiRequest({ system: 's', contents: [], tools: [] }).tools, undefined, 'no tools block when none are offered');
});

test('function calls are read, hidden reasoning is dropped, and thought signatures are kept untouched', () => {
  const parsed = parseGeminiResponse(toolCallResponse);
  assert.deepEqual(parsed.calls, [{ name: 'find_clients', args: { text: 'Kiran' }, id: undefined }]);
  assert.equal(parsed.text, '');
  const kept = parsed.content.parts.find((p) => p.functionCall);
  assert.equal(kept.thoughtSignature, 'SIG-ABC');
});

test('plain answers are returned as text', () => {
  const parsed = parseGeminiResponse(textResponse);
  assert.equal(parsed.text, 'Yes, it was received.');
  assert.equal(parsed.calls.length, 0);
});

test('model order: the configured model first, then the safe fallbacks', () => {
  assert.deepEqual(configuredModels({}), ['gemini-3.8-flash', 'gemini-3.5-flash', 'gemini-2.5-flash']);
  assert.deepEqual(configuredModels({ CA_AGENT_MODEL: 'gemini-3.5-flash' }), ['gemini-3.5-flash', 'gemini-3.8-flash', 'gemini-2.5-flash']);
});

test('a model that is not available falls through to the next one, and the working one is remembered', async () => {
  const calls = [];
  const post = async (url) => {
    calls.push(url.match(/models\/([^:]+):/)[1]);
    if (url.includes('gemini-3.8-flash')) {
      const error = new Error('Request failed with status code 404');
      error.response = { status: 404, data: { error: { message: 'models/gemini-3.8-flash is not found for API version v1beta' } } };
      throw error;
    }
    return { data: textResponse };
  };
  const client = createGeminiClient({ post, getKey: async () => 'KEY123', models: ['gemini-3.8-flash', 'gemini-3.5-flash'] });
  const first = await client.generate({ system: 's', turns: [], tools: [] });
  assert.equal(first.model, 'gemini-3.5-flash');
  await client.generate({ system: 's', turns: [], tools: [] });
  assert.deepEqual(calls, ['gemini-3.8-flash', 'gemini-3.5-flash', 'gemini-3.5-flash'], 'the unavailable model is not retried every turn');
});

test('real errors are not hidden by trying other models, and the API key never appears in the error', async () => {
  const post = async () => {
    const error = new Error('Request failed with status code 400 https://generativelanguage.googleapis.com/v1beta/models/x:generateContent?key=KEY123');
    error.response = { status: 400, data: { error: { message: 'Invalid function declaration' } } };
    throw error;
  };
  const client = createGeminiClient({ post, getKey: async () => 'KEY123', models: ['a', 'b'] });
  await assert.rejects(() => client.generate({ system: 's', turns: [], tools: [] }), (error) => {
    assert.match(error.message, /Invalid function declaration/);
    assert.ok(!error.message.includes('KEY123'));
    return true;
  });
});

test('no API key and blocked requests fail clearly', async () => {
  await assert.rejects(() => createGeminiClient({ getKey: async () => null }).generate({ system: 's', turns: [] }), /No Gemini API key/);
  const blocked = createGeminiClient({ post: async () => ({ data: { promptFeedback: { blockReason: 'SAFETY' }, candidates: [] } }), getKey: async () => 'k', models: ['a'] });
  await assert.rejects(() => blocked.generate({ system: 's', turns: [] }), /blocked/);
});

test('neutral turns convert to Gemini messages, and a Gemini model message is replayed exactly (thought signature kept)', () => {
  const rawContent = { role: 'model', parts: [{ functionCall: { name: 'find_clients', args: { text: 'K' } }, thoughtSignature: 'SIG-1' }] };
  const contents = toGeminiContents([
    { role: 'user', text: 'hi' },
    { role: 'assistant', text: '', toolCalls: [{ id: 'c1', name: 'find_clients', args: { text: 'K' } }], raw: { provider: 'gemini', content: rawContent } },
    { role: 'tool', results: [{ id: 'c1', name: 'find_clients', result: { found: true } }] },
    { role: 'assistant', text: 'Found.' },
  ]);
  assert.deepEqual(contents[1], rawContent);
  assert.deepEqual(contents[2], { role: 'user', parts: [{ functionResponse: { name: 'find_clients', response: { result: { found: true } } } }] });
  assert.deepEqual(contents[3], { role: 'model', parts: [{ text: 'Found.' }] });
});

test('a message produced by another provider is rebuilt from its tool calls, not replayed', () => {
  const contents = toGeminiContents([
    { role: 'assistant', text: '', toolCalls: [{ id: 'x', name: 'list_operations', args: {} }], raw: { provider: 'groq' } },
  ]);
  assert.deepEqual(contents[0], { role: 'model', parts: [{ functionCall: { name: 'list_operations', args: {} } }] });
});

test('the client returns provider-neutral answers', async () => {
  const client = createGeminiClient({ post: async () => ({ data: toolCallResponse }), getKey: async () => 'k', models: ['m'] });
  const result = await client.generate({ system: 's', turns: [{ role: 'user', text: 'hi' }], tools: [] });
  assert.equal(result.calls[0].name, 'find_clients');
  assert.equal(result.raw.provider, 'gemini');
  assert.equal(result.raw.content.parts.find((p) => p.functionCall).thoughtSignature, 'SIG-ABC');
});
