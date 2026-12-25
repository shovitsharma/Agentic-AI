import './_local-test-env.mjs';
import { TEST_MONGO_URI } from './_local-test-env.mjs';
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { getOperationHistory } from '../controllers/caOperationController.js';
import WhatsAppMessage from '../models/WhatsAppMessage.js';
import { owner, resetData, makeClient, makeOperation, makeEvent, makeAttempt } from './_agent-fixtures.mjs';

const hours = (n) => new Date(Date.UTC(2026, 10, 10) + n * 3600_000);

const history = async (op) => {
  const res = { json(payload) { this.body = payload; } };
  await getOperationHistory({ caOwner: owner, params: { id: String(op._id) }, query: {}, user: {} }, res);
  return res.body.data;
};

before(async () => { await mongoose.connect(TEST_MONGO_URI); });
after(async () => { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); });
beforeEach(resetData);

test('a new operation does not show the client\'s earlier documents and messages', async () => {
  const dev = await makeClient('DevMama LLC');
  // Old history from before this operation existed.
  await makeEvent(null, dev, { type: 'document.verified', occurredAt: hours(-300), payload: { docType: 'PAN_CARD' } });
  await makeEvent(null, dev, { type: 'document.received', occurredAt: hours(-200), payload: { docType: 'AADHAR_CARD' } });
  await makeEvent(null, dev, { type: 'client.message_received', occurredAt: hours(-100), payload: { text: 'hello' } });

  const { op } = await makeOperation(dev, 'Collect Aadhaar', { extra: { activatedAt: hours(0) } });
  await makeEvent(op, dev, { type: 'operation.activated', source: 'system', occurredAt: hours(0) });

  const data = await history(op);
  assert.deepEqual(data.events.map((e) => e.type), ['operation.activated']);
});

test('what the client does while the operation is running does show up', async () => {
  const dev = await makeClient('DevMama LLC');
  await makeEvent(null, dev, { type: 'document.verified', occurredAt: hours(-50) });
  const { op } = await makeOperation(dev, 'Collect Aadhaar', { extra: { activatedAt: hours(0) } });
  await makeEvent(null, dev, { type: 'client.message_received', occurredAt: hours(2), payload: { text: 'sending it now' } });
  await makeEvent(null, dev, { type: 'document.received', occurredAt: hours(3), payload: { docType: 'AADHAR_CARD' } });

  const data = await history(op);
  assert.deepEqual(data.events.map((e) => e.type).sort(), ['client.message_received', 'document.received']);
});

test('after an operation is stopped, later client activity is not attributed to it', async () => {
  const dev = await makeClient('DevMama LLC');
  const { op } = await makeOperation(dev, 'Collect Aadhaar', { status: 'stopped', extra: { activatedAt: hours(0), stoppedAt: hours(5) } });
  await makeEvent(null, dev, { type: 'document.received', occurredAt: hours(2) });
  await makeEvent(null, dev, { type: 'document.verified', occurredAt: hours(9) });

  const data = await history(op);
  assert.deepEqual(data.events.map((e) => e.type), ['document.received']);
});

test('events recorded against the operation itself always show, whenever they happened', async () => {
  const dev = await makeClient('DevMama LLC');
  const { op } = await makeOperation(dev, 'Collect Aadhaar', { extra: { activatedAt: hours(0) } });
  await makeEvent(op, dev, { type: 'operation.paused', source: 'staff', occurredAt: hours(1) });
  await makeEvent(op, dev, { type: 'operation.resumed', source: 'staff', occurredAt: hours(30) });
  const data = await history(op);
  assert.deepEqual(data.events.map((e) => e.type).sort(), ['operation.paused', 'operation.resumed']);
});

test('an operation that has not been activated yet shows no client history at all', async () => {
  const dev = await makeClient('DevMama LLC');
  await makeEvent(null, dev, { type: 'document.received', occurredAt: hours(-10) });
  const { op } = await makeOperation(dev, 'Not started', { status: 'ready' });
  await makeEvent(null, dev, { type: 'client.message_received', occurredAt: hours(1) });
  const data = await history(op);
  assert.equal(data.events.length, 0);
});

test('a WhatsApp message that WhatsApp rejected shows as failed with its error, not as "sent"', async () => {
  const dev = await makeClient('DevMama LLC');
  const { op, tasks } = await makeOperation(dev, 'Collect Aadhaar', { extra: { activatedAt: hours(0) } });
  await WhatsAppMessage.collection.insertOne({ _id: new mongoose.Types.ObjectId(), providerMessageId: 'wamid.FAIL', status: 'failed', error: 'Template paused by Meta', templateName: 'doc_reminder' });
  await WhatsAppMessage.collection.insertOne({ _id: new mongoose.Types.ObjectId(), providerMessageId: 'wamid.OK', status: 'delivered', templateName: 'doc_reminder' });
  await makeAttempt(op, tasks[0], dev, { channel: 'whatsapp', status: 'sent', providerReference: 'wamid.FAIL' });
  await makeAttempt(op, tasks[0], dev, { channel: 'whatsapp', status: 'sent', providerReference: 'wamid.OK' });
  const data = await history(op);
  const failed = data.attempts.find((a) => a.providerReference === 'wamid.FAIL');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, 'Template paused by Meta');
  assert.equal(data.attempts.find((a) => a.providerReference === 'wamid.OK').status, 'delivered');
});
