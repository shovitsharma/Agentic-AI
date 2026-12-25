// Shared test data for the assistant's tools and engine tests. Needs the local test database (see _local-test-env.mjs).
import mongoose from 'mongoose';
import CaClient from '../models/CaClient.js';
import CaEngagement from '../models/CaEngagement.js';
import CaInvoice from '../models/CaInvoice.js';
import CaOperation from '../models/CaOperation.js';
import CaOperationAttempt from '../models/CaOperationAttempt.js';
import CaOperationEvent from '../models/CaOperationEvent.js';
import CaOperationExecution from '../models/CaOperationExecution.js';

export const owner = new mongoose.Types.ObjectId();
let seq = 0;
const uniquePhone = () => `+9188${String(++seq).padStart(8, '0')}`;

export const resetData = () => Promise.all([CaClient, CaEngagement, CaInvoice, CaOperation, CaOperationAttempt, CaOperationEvent, CaOperationExecution].map((m) => m.deleteMany({})));

export const makeClient = (name, extra = {}) => CaClient.create({ owner, name, phone: uniquePhone(), ...extra });

export const makeOperation = async (client, name, { status = 'active', documentType = 'GST_CERTIFICATE', tasks = [{ status: 'active' }], goal = {}, extra = {} } = {}) => {
  const op = await CaOperation.create({
    owner,
    name,
    goal: { kind: 'document_collection', client: client?._id, documentType, ...goal },
    channels: [{ kind: 'whatsapp', templateName: 't', templateLanguage: 'en' }],
    status,
    ...extra,
  });
  const created = [];
  for (const task of tasks) {
    created.push(await CaOperationExecution.create({ owner, operation: op._id, client: task.client?._id || client._id, nextEligibleAt: new Date(Date.now() + 3600_000), ...task, client: task.client?._id || client._id }));
  }
  return { op, tasks: created };
};

export const makeAttempt = (op, task, client, over = {}) => CaOperationAttempt.create({
  owner, operation: op._id, execution: task._id, client: client._id, cycle: 0, actionIndex: Math.floor(Math.random() * 1e6), channel: 'whatsapp',
  idempotencyKey: `k${Math.random()}`, status: 'sent', ...over,
});

export const makeEvent = (op, client, over = {}) => CaOperationEvent.create({
  owner, operation: op?._id || null, client: client._id, eventKey: `e${Math.random()}`, type: 'document.received', source: 'client', payload: {}, ...over,
});

export const makeInvoice = (client, over = {}) => CaInvoice.collection.insertOne({
  owner, client: client._id, invoiceNumber: `INV-${Math.floor(Math.random() * 1e6)}`, status: 'overdue', dueAt: new Date(Date.now() - 86400000), totalPaise: 118000, paidPaise: 18000, createdAt: new Date(), updatedAt: new Date(), ...over,
});
