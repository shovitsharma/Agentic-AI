import './_local-test-env.mjs';
import { TEST_MONGO_URI } from './_local-test-env.mjs';
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import CaClient from '../models/CaClient.js';
import CaOperation from '../models/CaOperation.js';
import CaOperationExecution from '../models/CaOperationExecution.js';
import CaAuditLog from '../models/CaAuditLog.js';
import { toolControlOperation } from '../services/caOperationAgent.js';

const owner = new mongoose.Types.ObjectId();
const ctx = { caOwner: owner, user: { _id: new mongoose.Types.ObjectId(), name: 'Test Staff' }, ip: '127.0.0.1', headers: {} };

let devMama;
let otherClient;

const makeOperation = async ({ client, name, documentType = 'GST_CERTIFICATE', status = 'active', executionStatuses = ['active'] }) => {
  const op = await CaOperation.create({
    owner,
    name,
    goal: { kind: 'document_collection', client: client._id, documentType },
    channels: [{ kind: 'whatsapp', templateName: 'doc_reminder', templateLanguage: 'en' }],
    status,
  });
  for (const execStatus of executionStatuses) {
    const c = executionStatuses.length > 1 ? await CaClient.create({ owner, name: `Extra ${new mongoose.Types.ObjectId()}`, phone: `+9199${Math.floor(Math.random() * 1e8)}` }) : client;
    await CaOperationExecution.create({ owner, operation: op._id, client: c._id, status: execStatus, nextEligibleAt: new Date(Date.now() + 3600_000) });
  }
  return op;
};

const executionStatuses = async (op) =>
  (await CaOperationExecution.find({ operation: op._id }).lean()).map((e) => e.status).sort();

before(async () => {
  await mongoose.connect(TEST_MONGO_URI);
});

after(async () => {
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

beforeEach(async () => {
  await Promise.all([CaOperation.deleteMany({}), CaOperationExecution.deleteMany({}), CaClient.deleteMany({}), CaAuditLog.deleteMany({})]);
  devMama = await CaClient.create({ owner, name: 'DevMama LLC', phone: '+911111111111' });
  otherClient = await CaClient.create({ owner, name: 'Acme Traders', phone: '+922222222222' });
});

test('pause really pauses the client tasks too, not just the label', async () => {
  const op = await makeOperation({ client: devMama, name: 'Collect GST', executionStatuses: ['active', 'waiting'] });
  const result = await toolControlOperation({ owner, ctx, operationId: String(op._id), action: 'pause' });
  assert.equal(result.success, true);
  assert.equal(result.operation.status, 'paused');
  assert.deepEqual(await executionStatuses(op), ['paused', 'paused']);
  assert.equal(await CaAuditLog.countDocuments({ action: 'operation.pause' }), 1);
});

test('resume restarts the paused client tasks so they will run again', async () => {
  const op = await makeOperation({ client: devMama, name: 'Collect GST', status: 'paused', executionStatuses: ['paused'] });
  const result = await toolControlOperation({ owner, ctx, operationId: String(op._id), action: 'resume' });
  assert.equal(result.success, true);
  assert.equal(result.operation.status, 'active');
  assert.deepEqual(await executionStatuses(op), ['waiting']);
  const refreshed = await CaOperation.findById(op._id).lean();
  assert.ok(refreshed.schedule?.nextRunAt, 'next run must be scheduled');
});

test('stop ends the operation and cancels its client tasks', async () => {
  const op = await makeOperation({ client: devMama, name: 'Collect GST', executionStatuses: ['active', 'waiting'] });
  const result = await toolControlOperation({ owner, ctx, operationId: String(op._id), action: 'stop', reason: 'Client asked us to stop' });
  assert.equal(result.success, true);
  assert.equal(result.operation.status, 'stopped');
  assert.deepEqual(await executionStatuses(op), ['cancelled', 'cancelled']);
});

test('a stopped operation cannot be resumed (no ghost "active" operation)', async () => {
  const op = await makeOperation({ client: devMama, name: 'Collect GST', status: 'stopped', executionStatuses: ['cancelled'] });
  const result = await toolControlOperation({ owner, ctx, operationId: String(op._id), action: 'resume' });
  assert.equal(result.success, false);
  assert.equal((await CaOperation.findById(op._id).lean()).status, 'stopped');
  assert.deepEqual(await executionStatuses(op), ['cancelled']);
});

test('when several operations match, nothing is changed and the candidates are returned', async () => {
  const a = await makeOperation({ client: devMama, name: 'Collect GST Certificate' });
  const b = await makeOperation({ client: devMama, name: 'Collect PAN Card', documentType: 'PAN_CARD' });
  const result = await toolControlOperation({ owner, ctx, clientName: 'DevMama', action: 'stop' });
  assert.equal(result.success, false);
  assert.equal(result.ambiguous, true);
  assert.equal(result.candidates.length, 2);
  assert.equal((await CaOperation.findById(a._id).lean()).status, 'active');
  assert.equal((await CaOperation.findById(b._id).lean()).status, 'active');
});

test('a client plus a document description picks exactly one operation', async () => {
  const gst = await makeOperation({ client: devMama, name: 'Collect GST Certificate' });
  const pan = await makeOperation({ client: devMama, name: 'Collect PAN Card', documentType: 'PAN_CARD' });
  const result = await toolControlOperation({ owner, ctx, clientName: 'DevMama', query: 'PAN', action: 'pause' });
  assert.equal(result.success, true);
  assert.equal((await CaOperation.findById(pan._id).lean()).status, 'paused');
  assert.equal((await CaOperation.findById(gst._id).lean()).status, 'active');
});

test('it will not act on another workspace\'s operation', async () => {
  const foreignOwner = new mongoose.Types.ObjectId();
  const foreignClient = await CaClient.create({ owner: foreignOwner, name: 'Foreign Ltd', phone: '+933333333333' });
  const op = await CaOperation.create({
    owner: foreignOwner,
    name: 'Foreign op',
    goal: { kind: 'document_collection', client: foreignClient._id, documentType: 'GST_CERTIFICATE' },
    channels: [{ kind: 'whatsapp', templateName: 't', templateLanguage: 'en' }],
    status: 'active',
  });
  const result = await toolControlOperation({ owner, ctx, operationId: String(op._id), action: 'stop' });
  assert.equal(result.success, false);
  assert.equal((await CaOperation.findById(op._id).lean()).status, 'active');
});

test('vague or unknown targets change nothing, and special characters are safe', async () => {
  const op = await makeOperation({ client: devMama, name: 'Collect GST' });
  assert.equal((await toolControlOperation({ owner, ctx, action: 'stop' })).success, false);
  assert.equal((await toolControlOperation({ owner, ctx, clientName: 'Zzq(Nobody [*', action: 'stop' })).success, false);
  assert.equal((await toolControlOperation({ owner, ctx, operationId: String(new mongoose.Types.ObjectId()), action: 'stop' })).success, false);
  assert.equal((await CaOperation.findById(op._id).lean()).status, 'active');
});
