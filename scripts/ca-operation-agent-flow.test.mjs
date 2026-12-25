import './_local-test-env.mjs';
import { TEST_MONGO_URI } from './_local-test-env.mjs';
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import CaClient from '../models/CaClient.js';
import CaInvoice from '../models/CaInvoice.js';
import CaOperation from '../models/CaOperation.js';
import CaOperationExecution from '../models/CaOperationExecution.js';
import CaOperationAttempt from '../models/CaOperationAttempt.js';
import {
  runAgentTurn,
  toolGetOperationsStatus,
  toolGetOperationHistory,
  toolGetClientContext,
  toolGetActivitySummary,
  findClients,
  toolGetProblemClients,
} from '../services/caOperationAgent.js';

const owner = new mongoose.Types.ObjectId();
const ctx = { caOwner: owner, user: { _id: new mongoose.Types.ObjectId(), name: 'Test Staff' }, ip: '127.0.0.1', headers: {} };
let phoneSeq = 0;
const phone = () => `+9177${String(++phoneSeq).padStart(8, '0')}`;

const client = (name, extra = {}) => CaClient.create({ owner, name, phone: phone(), ...extra });

const operation = async (c, name, { status = 'active', documentType = 'GST_CERTIFICATE', executions = [{ status: 'active' }] } = {}) => {
  const op = await CaOperation.create({
    owner,
    name,
    goal: { kind: 'document_collection', client: c._id, documentType },
    channels: [{ kind: 'whatsapp', templateName: 't', templateLanguage: 'en' }],
    status,
  });
  const created = [];
  for (const e of executions) {
    created.push(await CaOperationExecution.create({ owner, operation: op._id, client: c._id, nextEligibleAt: new Date(), ...e }));
  }
  return { op, executions: created };
};

// A scripted stand-in for the AI model. Step 1 returns the routing JSON, step 2 echoes what it was given
// so the tests can see exactly what the assistant would have told the model.
const scriptedModel = (dispatch) => {
  const calls = [];
  const llm = async (system, user, options = {}) => {
    calls.push({ system, user, options });
    if (options.json) return JSON.stringify(dispatch);
    return `SUMMARY-INPUT:${user}`;
  };
  llm.calls = calls;
  return llm;
};

before(async () => { await mongoose.connect(TEST_MONGO_URI); });
after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
beforeEach(async () => {
  await Promise.all([CaClient, CaInvoice, CaOperation, CaOperationExecution, CaOperationAttempt].map((m) => m.deleteMany({})));
});

test('asking about one operation by ID returns only that operation even if the model picks the "all operations" tool', async () => {
  const dev = await client('DevMama LLC');
  const target = await operation(dev, 'Collect GST Certificate', { status: 'stopped', executions: [{ status: 'cancelled' }] });
  for (let i = 0; i < 6; i += 1) await operation(dev, `Other operation ${i}`);

  const llm = scriptedModel({ intent: 'status', tool: 'get_operations_status', toolArgs: {}, replyText: '' });
  const reply = await runAgentTurn({
    owner, clientId: null, messages: [], plannerContext: null, ctx, llm,
    instruction: `give status of this operation ${target.op._id}`,
  });

  assert.equal(reply.type, 'operation_history');
  assert.equal(reply.metadata.operation.operationId, String(target.op._id));
  assert.equal(reply.metadata.operations, undefined, 'must not attach the list of every operation');
  assert.ok(!reply.content.includes('Other operation'), 'the summary must not mention other operations');
});

test('an unknown operation ID says "not found" instead of showing a different operation', async () => {
  const dev = await client('DevMama LLC');
  await operation(dev, 'Collect GST Certificate');
  const result = await toolGetOperationHistory({ owner, operationId: String(new mongoose.Types.ObjectId()) });
  assert.equal(result.operation, null);
  assert.match(result.message, /no matching operation/i);
});

test('status for one operation id returns just that operation', async () => {
  const dev = await client('DevMama LLC');
  const a = await operation(dev, 'A');
  await operation(dev, 'B');
  const rows = await toolGetOperationsStatus({ owner, operationId: String(a.op._id) });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, 'A');
});

test('ended operations carry no next-run time; live ones do', async () => {
  const dev = await client('DevMama LLC');
  const stopped = await operation(dev, 'Stopped op', { status: 'stopped', executions: [{ status: 'cancelled' }] });
  const live = await operation(dev, 'Live op');
  await CaOperation.updateMany({ owner }, { $set: { 'schedule.nextRunAt': new Date() } });
  const rows = await toolGetOperationsStatus({ owner });
  assert.equal(rows.find((r) => r.operationId === String(stopped.op._id)).nextRunAt, null);
  assert.ok(rows.find((r) => r.operationId === String(live.op._id)).nextRunAt);
});

test('"which clients are blocked or have errors" lists stuck clients inside live operations only', async () => {
  const stuck = await client('Stuck Traders');
  const fine = await client('Fine Traders');
  const ended = await client('Ended Traders');
  await operation(stuck, 'Collect PAN', { executions: [{ status: 'blocked', lastError: 'No WhatsApp consent' }] });
  await operation(fine, 'Collect GST', { executions: [{ status: 'active' }] });
  await operation(ended, 'Old op', { status: 'stopped', executions: [{ status: 'failed', lastError: 'old failure' }] });

  const result = await toolGetProblemClients({ owner });
  assert.equal(result.problems.length, 1);
  assert.equal(result.problems[0].clientName, 'Stuck Traders');
  assert.equal(result.problems[0].reason, 'No WhatsApp consent');

  const llm = scriptedModel({ intent: 'status', tool: 'get_problem_clients', toolArgs: {}, replyText: '' });
  const reply = await runAgentTurn({ owner, clientId: null, messages: [], plannerContext: null, ctx, llm, instruction: 'Which clients are blocked or have errors?' });
  assert.match(reply.content, /Stuck Traders/);
  assert.doesNotMatch(reply.content, /Ended Traders|Fine Traders/);
});

test('"summarize today\'s follow-up attempts" counts recent attempts by channel and outcome', async () => {
  const dev = await client('DevMama LLC');
  const { op, executions } = await operation(dev, 'Collect GST');
  const base = { owner, operation: op._id, execution: executions[0]._id, client: dev._id, cycle: 0 };
  await CaOperationAttempt.create({ ...base, actionIndex: 0, channel: 'whatsapp', status: 'delivered', idempotencyKey: 'a' });
  await CaOperationAttempt.create({ ...base, actionIndex: 1, channel: 'voice', status: 'failed', error: 'No answer', idempotencyKey: 'b' });
  const old = await CaOperationAttempt.create({ ...base, actionIndex: 2, channel: 'voice', status: 'sent', idempotencyKey: 'c' });
  await CaOperationAttempt.collection.updateOne({ _id: old._id }, { $set: { createdAt: new Date(Date.now() - 5 * 24 * 3600 * 1000) } });

  const today = await toolGetActivitySummary({ owner, hours: 24 });
  assert.equal(today.totalAttempts, 2);
  assert.deepEqual(today.byChannel, { whatsapp: 1, voice: 1 });
  assert.equal(today.recent.find((r) => r.channel === 'voice').clientName, 'DevMama LLC');

  const week = await toolGetActivitySummary({ owner, hours: 168 });
  assert.equal(week.totalAttempts, 3);
});

test('"what documents is <client> missing" works in firm-wide mode by looking the client up by name', async () => {
  await client('DevMama LLC', { requiredDocs: ['PAN_CARD', 'GST_CERTIFICATE'], receivedDocs: [{ docType: 'PAN_CARD' }] });
  const result = await toolGetClientContext({ owner, clientName: 'devmama' });
  assert.equal(result.client.name, 'DevMama LLC');
  assert.deepEqual(result.pendingDocs, ['GST_CERTIFICATE']);

  const none = await toolGetClientContext({ owner, clientName: 'Nobody' });
  assert.equal(none.client, null);
  assert.match(none.message, /no matching client/i);
});

test('two clients with similar names: asks which one instead of guessing', async () => {
  await client('Acme Traders');
  await client('Acme Textiles');
  const result = await toolGetClientContext({ owner, clientName: 'Acme' });
  assert.equal(result.client, null);
  assert.deepEqual(result.ambiguous.sort(), ['Acme Textiles', 'Acme Traders']);
});

test('stop request on an ambiguous target changes nothing and tells the model to ask', async () => {
  const dev = await client('DevMama LLC');
  const a = await operation(dev, 'Collect GST Certificate');
  const b = await operation(dev, 'Collect PAN Card', { documentType: 'PAN_CARD' });
  const llm = scriptedModel({ intent: 'control', tool: 'control_operation', toolArgs: { action: 'stop', clientName: 'DevMama' }, replyText: '' });
  const reply = await runAgentTurn({ owner, clientId: null, messages: [], plannerContext: null, ctx, llm, instruction: 'stop the DevMama operation' });
  assert.match(reply.content, /"ambiguous": true/);
  assert.equal((await CaOperation.findById(a.op._id).lean()).status, 'active');
  assert.equal((await CaOperation.findById(b.op._id).lean()).status, 'active');
});

test('a clear stop request really stops it and the assistant reports the new state', async () => {
  const dev = await client('DevMama LLC');
  const a = await operation(dev, 'Collect GST Certificate');
  const llm = scriptedModel({ intent: 'control', tool: 'control_operation', toolArgs: { action: 'stop', operationId: String(a.op._id) }, replyText: '' });
  const reply = await runAgentTurn({ owner, clientId: null, messages: [], plannerContext: null, ctx, llm, instruction: `stop operation ${a.op._id}` });
  assert.match(reply.content, /"success": true/);
  assert.equal((await CaOperation.findById(a.op._id).lean()).status, 'stopped');
  assert.equal(reply.metadata.operation.status, 'stopped');
});

test('the summary step asks the model for plain text; the routing step asks for JSON', async () => {
  const dev = await client('DevMama LLC');
  await operation(dev, 'Collect GST');
  const llm = scriptedModel({ intent: 'status', tool: 'get_operations_status', toolArgs: {}, replyText: '' });
  await runAgentTurn({ owner, clientId: null, messages: [], plannerContext: null, ctx, llm, instruction: 'show all active operations' });
  assert.equal(llm.calls[0].options.json, true);
  assert.equal(llm.calls[1].options.json, undefined);
});

test('client names are found however the user types them (spaces, case, partial, phone number)', async () => {
  const kiran = await CaClient.create({ owner, name: 'KiranLLC', phone: '+919000115501' });
  await client('Acme Traders');
  await client('Acme Textiles');

  for (const text of ['Kiran LLC', 'kiran llc', 'KiranLLC', 'Kiran', 'kiran-llc', '9000115501', '+91 90001 15501', 'Kiran Pvt Ltd']) {
    const { matches } = await findClients({ owner, text });
    assert.deepEqual(matches.map((m) => String(m._id)), [String(kiran._id)], `"${text}" should find KiranLLC`);
  }

  const acme = await findClients({ owner, text: 'Acme' });
  assert.equal(acme.matches.length, 2, 'a name shared by two clients returns both so the assistant can ask which');
});

test('a client that does not exist returns suggestions, and odd characters are safe', async () => {
  await CaClient.create({ owner, name: 'KiranLLC', phone: '+919000115501' });
  const none = await findClients({ owner, text: 'Kirana Stores' });
  assert.equal(none.matches.length, 0);
  assert.deepEqual(none.suggestions, ['KiranLLC']);
  assert.deepEqual((await findClients({ owner, text: 'Dev(Mama [*' })).matches, []);
  assert.deepEqual((await findClients({ owner, text: '' })).matches, []);
});

test('"was GST collected from Kiran LLC" finds KiranLLC and reports the pending document', async () => {
  await CaClient.create({ owner, name: 'KiranLLC', phone: '+919000115501', requiredDocs: ['GST_CERTIFICATE'], receivedDocs: [] });
  const llm = scriptedModel({ intent: 'status', tool: 'get_client_context', toolArgs: { clientName: 'Kiran LLC' }, replyText: '' });
  const reply = await runAgentTurn({ owner, clientId: null, messages: [], plannerContext: null, ctx, llm, instruction: 'was GST collected from Kiran LLC?' });
  assert.match(reply.content, /KiranLLC/);
  assert.match(reply.content, /GST_CERTIFICATE/);
  assert.doesNotMatch(reply.content, /No matching client/);
});

test('asking about operations of a client that does not exist shows nothing instead of everything', async () => {
  const dev = await client('DevMama LLC');
  await operation(dev, 'Collect GST');
  const rows = await toolGetOperationsStatus({ owner, clientName: 'Nonexistent Company' });
  assert.deepEqual(rows, []);
});

test('operations are found through a loosely typed client name', async () => {
  const kiran = await CaClient.create({ owner, name: 'KiranLLC', phone: '+919000115501' });
  await operation(kiran, 'Collect GST Certificate');
  const dev = await client('DevMama LLC');
  await operation(dev, 'Collect PAN');
  const rows = await toolGetOperationsStatus({ owner, clientName: 'Kiran LLC' });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, 'Collect GST Certificate');
  const history = await toolGetOperationHistory({ owner, clientName: 'kiran llc' });
  assert.equal(history.operation.name, 'Collect GST Certificate');
});
