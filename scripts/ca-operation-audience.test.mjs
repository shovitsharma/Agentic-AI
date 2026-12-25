import test from 'node:test';
import assert from 'node:assert/strict';
import { audienceSkipReason, pendingDocuments, receivedDocTypes } from '../services/caOperationAudience.js';

test('received and verified documents count as present, rejected ones do not', () => {
  const client = { receivedDocs: [
    { docType: 'PAN_CARD', status: 'received' },
    { docType: 'BANK_STATEMENT', status: 'verified' },
    { docType: 'GST_CERTIFICATE', status: 'rejected' },
  ] };
  const received = receivedDocTypes(client);
  assert.equal(received.has('PAN_CARD'), true);
  assert.equal(received.has('BANK_STATEMENT'), true);
  assert.equal(received.has('GST_CERTIFICATE'), false);
});

test('pending documents follow the matched service engagements', () => {
  const client = { receivedDocs: [{ docType: 'PAN_CARD', status: 'received' }] };
  const engagements = [
    { service: 'GST Registration', requiredDocs: ['PAN_CARD', 'AADHAR_CARD', 'BANK_STATEMENT'] },
    { service: 'ITR Filing', requiredDocs: ['FORM_16'] },
  ];
  assert.deepEqual(pendingDocuments({ client, engagements, service: 'GST', allPendingDocs: true }), ['AADHAR_CARD', 'BANK_STATEMENT']);
  assert.deepEqual(pendingDocuments({ client, engagements, allPendingDocs: true }), ['AADHAR_CARD', 'BANK_STATEMENT', 'FORM_16']);
});

test('explicit document lists keep their requested order and skip received ones', () => {
  const client = { receivedDocs: [{ docType: 'PAN_CARD', status: 'received' }] };
  assert.deepEqual(pendingDocuments({ client, documents: ['PAN_CARD', 'BANK_STATEMENT'], allPendingDocs: false }), ['BANK_STATEMENT']);
});

test('explicitly selected clients are asked even when the document is not on their checklist', () => {
  const client = { requiredDocs: ['GST_CERTIFICATE', 'BANK_STATEMENT'] };
  assert.deepEqual(pendingDocuments({ client, documents: ['PAN_CARD'], allPendingDocs: false }), []);
  assert.deepEqual(pendingDocuments({ client, documents: ['PAN_CARD'], allPendingDocs: false, forceDocuments: true }), ['PAN_CARD']);
  const alreadyHas = { requiredDocs: [], receivedDocs: [{ docType: 'PAN_CARD', status: 'received' }] };
  assert.deepEqual(pendingDocuments({ client: alreadyHas, documents: ['PAN_CARD'], forceDocuments: true }), []);
});

test('skipped clients report why they are not contacted', () => {
  assert.equal(audienceSkipReason({ client: { requiredDocs: ['GST_CERTIFICATE'] }, documents: ['PAN_CARD'], forceDocuments: true }), 'already_submitted');
  assert.equal(audienceSkipReason({ client: { requiredDocs: ['GST_CERTIFICATE'] }, documents: ['PAN_CARD'], forceDocuments: false }), 'not_required');
  assert.equal(audienceSkipReason({ client: {}, documents: ['PAN_CARD'], allPendingDocs: true }), 'nothing_pending');
  assert.equal(audienceSkipReason({ client: { receivedDocs: [{ docType: 'PAN_CARD', status: 'verified' }] }, documents: ['PAN_CARD'], forceDocuments: true }), 'already_submitted');
});
