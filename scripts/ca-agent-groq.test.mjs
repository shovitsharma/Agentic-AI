import test from 'node:test';
import assert from 'node:assert/strict';
import { createGroqClient, parseOpenAIResponse, toOpenAIMessages, toOpenAITools } from '../services/caAgent/groq.js';
import { createLlm } from '../services/caAgent/llm.js';

const decl = { name: 'find_clients', description: 'Find clients', parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } };

test('tools are sent in the OpenAI function format', () => {
  assert.deepEqual(toOpenAITools([decl]), [{ type: 'function', function: { name: 'find_clients', description: 'Find clients', parameters: decl.parameters } }]);
});

test('the conversation becomes system / user / assistant tool_calls / tool messages', () => {
  const messages = toOpenAIMessages('SYS', [
    { role: 'user', text: 'did kiran send it?' },
    { role: 'assistant', text: '', toolCalls: [{ id: 'call_1', name: 'find_clients', args: { text: 'kiran' } }] },
    { role: 'tool', results: [{ id: 'call_1', name: 'find_clients', result: { found: true } }] },
    { role: 'assistant', text: 'Yes.' },
  ]);
  assert.deepEqual(messages[0], { role: 'system', content: 'SYS' });
  assert.deepEqual(messages[2], { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'find_clients', arguments: '{"text":"kiran"}' } }] });
  assert.deepEqual(messages[3], { role: 'tool', tool_call_id: 'call_1', content: '{"found":true}' });
  assert.deepEqual(messages[4], { role: 'assistant', content: 'Yes.' });
});

test('tool calls are parsed, bad arguments become empty, and inline reasoning is removed', () => {
  const parsed = parseOpenAIResponse({ choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [
    { id: 'a', type: 'function', function: { name: 'find_clients', arguments: '{"text":"kiran"}' } },
    { id: 'b', type: 'function', function: { name: 'get_invoices', arguments: 'not json' } },
  ] } }] });
  assert.deepEqual(parsed.calls, [{ id: 'a', name: 'find_clients', args: { text: 'kiran' } }, { id: 'b', name: 'get_invoices', args: {} }]);
  assert.equal(parseOpenAIResponse({ choices: [{ message: { content: '<think>hmm</think>Yes, received.' } }] }).text, 'Yes, received.');
});

test('the request carries the model, messages and tools; errors never leak the API key', async () => {
  let sent;
  const ok = createGroqClient({ post: async (url, body) => { sent = { url, body }; return { data: { model: 'openai/gpt-oss-120b', choices: [{ message: { content: 'hi' } }] } }; }, getKey: async () => 'KEY123', model: 'openai/gpt-oss-120b', baseUrl: 'https://api.test/v1' });
  const result = await ok.generate({ system: 'S', turns: [{ role: 'user', text: 'x' }], tools: [decl] });
  assert.equal(sent.url, 'https://api.test/v1/chat/completions');
  assert.equal(sent.body.tool_choice, 'auto');
  assert.equal(sent.body.tools[0].function.name, 'find_clients');
  assert.equal(result.text, 'hi');

  const failing = createGroqClient({ post: async () => { const e = new Error('Request failed with status code 401'); e.response = { data: { error: { message: 'Invalid API Key' } } }; throw e; }, getKey: async () => 'KEY123' });
  await assert.rejects(() => failing.generate({ system: 'S', turns: [] }), (error) => { assert.ok(!error.message.includes('KEY123')); assert.match(error.message, /Invalid API Key/); return true; });
  await assert.rejects(() => createGroqClient({ getKey: async () => '' }).generate({ system: 'S', turns: [] }), /No Groq API key/);
});

test('the router uses the first provider that works and skips ones without a key', async () => {
  const gemini = { name: 'gemini', generate: async () => { throw new Error('No Gemini API key is configured'); } };
  const groq = { name: 'groq', generate: async () => ({ text: 'from groq', calls: [], model: 'gpt-oss' }) };
  const llm = createLlm({ providers: [gemini, groq] });
  assert.equal((await llm.generate({ system: 's', turns: [] })).text, 'from groq');
  assert.equal(llm.model, 'groq:gpt-oss');

  const first = createLlm({ providers: [{ name: 'gemini', generate: async () => ({ text: 'from gemini', calls: [], model: 'g' }) }, groq] });
  assert.equal((await first.generate({ system: 's', turns: [] })).text, 'from gemini');
});

test('when every provider fails the last error is raised so the caller can fall back', async () => {
  const llm = createLlm({ providers: [{ name: 'a', generate: async () => { throw new Error('a down'); } }, { name: 'b', generate: async () => { throw new Error('b down'); } }] });
  await assert.rejects(() => llm.generate({ system: 's', turns: [] }), /b down/);
  await assert.rejects(() => createLlm({ providers: [] }).generate({ system: 's', turns: [] }), /No AI provider/);
});
