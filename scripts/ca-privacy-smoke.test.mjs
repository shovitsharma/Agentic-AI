import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import CaClient from '../models/CaClient.js';
import CaInvoice from '../models/CaInvoice.js';
import CaInvoicePayment from '../models/CaInvoicePayment.js';
import CaTask from '../models/CaTask.js';
import CaLead from '../models/CaLead.js';
import CaPortalSession from '../models/CaPortalSession.js';
import CaPrivacyRequest from '../models/CaPrivacyRequest.js';
import CaConsentRecord from '../models/CaConsentRecord.js';
import { anonymizeCaClient, buildCaClientDataExport } from '../services/caPrivacy.js';

const uri = 'mongodb://127.0.0.1:27017/ca_platform_privacy_drill';
let owner; let client; let request;

before(async () => {
  await mongoose.connect(uri);
  await mongoose.connection.dropDatabase();
  owner = new mongoose.Types.ObjectId();
  client = await CaClient.create({ owner, name: 'Privacy Smoke Client', phone: '+919876543210', email: 'privacy-smoke@example.invalid', notes: 'Private client note', profile: { pan: 'ABCDE1234F' } });
  const invoice = await CaInvoice.create({ owner, client: client._id, invoiceNumber: 'PRIVACY/2026/0001', financialYear: '2026-27', items: [{ description: 'Private note for Client', quantity: 1, unitPricePaise: 10000, subtotalPaise: 10000, discountPaise: 0, taxablePaise: 10000, taxPaise: 0, totalPaise: 10000 }], subtotalPaise: 10000, taxablePaise: 10000, taxPaise: 0, totalPaise: 10000, notes: 'Invoice personal note' });
  await CaInvoicePayment.create({ owner, invoice: invoice._id, mode: 'order', amountPaise: 10000, providerResponse: { secretPii: 'should be removed on erasure' } });
  await CaTask.create({ owner, client: client._id, title: 'Call Privacy Smoke Client', notes: 'Private task note' });
  await CaLead.create({ owner, convertedClientId: client._id, name: 'Privacy Smoke Client', phone: client.phone, email: client.email, source: 'manual', status: 'converted' });
  await CaPortalSession.create({ owner, client: client._id, tokenHash: `privacy-smoke-${client._id}`, type: 'session', expiresAt: new Date(Date.now() + 60_000) });
  request = await CaPrivacyRequest.create({ owner, client: client._id, type: 'erasure', requestedBy: 'client_portal', details: 'Please erase my profile' });
  await CaConsentRecord.create({ owner, client: client._id, channel: 'data_processing', status: 'consented', source: 'manual', note: 'Captured in person' });
});

after(async () => {
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

test('client export covers linked records without exposing provider secrets', async () => {
  const data = await buildCaClientDataExport({ owner, clientId: client._id });
  assert.equal(data.client.name, 'Privacy Smoke Client');
  assert.equal(data.invoices.length, 1);
  assert.equal(data.payments.length, 1);
  assert.equal('providerResponse' in data.payments[0], false);
  assert.equal(data.leads.length, 1);
  assert.equal(data.consentRecords.length, 1);
});

test('erasure anonymizes personal data, revokes sessions, and preserves invoice totals', async () => {
  const result = await anonymizeCaClient({ owner, clientId: client._id });
  assert.equal(result.financialRecordsRetained, true);
  const savedClient = await CaClient.findById(client._id).lean();
  assert.equal(savedClient.archivedAt instanceof Date, true);
  assert.match(savedClient.name, /^Erased client /);
  assert.equal(savedClient.email.includes('privacy-smoke@example.invalid'), false);
  assert.equal(savedClient.profile.pan, undefined);
  const invoice = await CaInvoice.findOne({ owner, client: client._id }).lean();
  assert.equal(invoice.totalPaise, 10000);
  assert.equal(invoice.notes, '');
  assert.equal(invoice.items[0].description, 'Professional services');
  const payment = await CaInvoicePayment.findOne({ owner, invoice: invoice._id }).lean();
  assert.equal(payment.providerResponse, undefined);
  const task = await CaTask.findOne({ owner }).lean();
  assert.equal(task.client, null);
  assert.equal(task.notes, '');
  const lead = await CaLead.findOne({ owner }).lean();
  assert.equal(lead.email, '');
  assert.equal(lead.phone.includes('9876543210'), false);
  const session = await CaPortalSession.findOne({ owner }).lean();
  assert.ok(session.revokedAt);
  const savedRequest = await CaPrivacyRequest.findById(request._id).lean();
  assert.equal(savedRequest.details, '');
  const consent = await CaConsentRecord.findOne({ owner, client: client._id, channel: 'data_processing', source: 'privacy-erasure' }).lean();
  assert.equal(consent.status, 'withdrawn');
  assert.equal(consent.note, '');
});
