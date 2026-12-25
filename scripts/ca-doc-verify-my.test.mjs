import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PAN_PATTERN,
  GSTIN_PATTERN,
  resolveExpectedDocs,
  verifyInboundDoc,
  buildDocReply,
  whatsappFileInfo,
} from '../services/caDocVerify.js';
import { docLabel } from '../services/caCore.js';

const upper = (v) => String(v || '').trim().toUpperCase();

test('PAN pattern matches valid Indian PAN format', () => {
  assert.equal(PAN_PATTERN.test('ABCDE1234F'), true);
  assert.equal(PAN_PATTERN.test('abcde1234f'.toUpperCase()), true);
  assert.equal(PAN_PATTERN.test('ABCDE1234A'), true);
  assert.equal(PAN_PATTERN.test('ABCDE1234X'), true);
  assert.equal(PAN_PATTERN.test('ABCDE1234'), false);
  assert.equal(PAN_PATTERN.test('1234512345A'), false);
});

test('GSTIN pattern matches valid Indian GSTIN format', () => {
  assert.equal(GSTIN_PATTERN.test('29AAECS8741R1ZM'), true);
  assert.equal(GSTIN_PATTERN.test('27BBBCD4789Q2ZM'), true);
  assert.equal(GSTIN_PATTERN.test('12AABCCDDEEFF'), false);
  assert.equal(GSTIN_PATTERN.test('29AABCCDDEEFFZ1A'), false);
  assert.equal(GSTIN_PATTERN.test('AAAAA'), false);
});

test('resolveExpectedDocs picks up expected docs from active operations', () => {
  const client = { _id: 'client1', requiredDocs: ['PAN_CARD'], receivedDocs: [], serviceType: 'GST Registration' };
  const executions = [{ documents: ['GST_CERTIFICATE'] }];
  const operations = [{ goal: { kind: 'document_collection', documentType: 'BANK_STATEMENT' } }];
  const expected = resolveExpectedDocs({ executions, operations, client });
  assert.deepEqual([...expected].sort(), ['BANK_STATEMENT', 'GST_CERTIFICATE'].sort());
});

test('resolveExpectedDocs falls back to missingDocs when no operations', () => {
  const client = { _id: 'client2', requiredDocs: ['PAN_CARD', 'AADHAR_CARD'], receivedDocs: [] };
  const expected = resolveExpectedDocs({ executions: [], operations: [], client });
  assert.deepEqual([...expected].sort(), ['PAN_CARD', 'AADHAR_CARD'].sort());
});

test('resolveExpectedDocs excludes already-received docs', () => {
  const client = { _id: 'client3', requiredDocs: ['PAN_CARD', 'AADHAR_CARD'], receivedDocs: [{ docType: 'PAN_CARD', status: 'verified' }] };
  const expected = resolveExpectedDocs({ client });
  assert.deepEqual(expected, ['AADHAR_CARD']);
});

test('verifyInboundDoc marks requested doc as matched when readable and high confidence', () => {
  const classification = { docType: 'PAN_CARD', confidence: 0.92, extractedId: 'ABCDE1234F', holderName: 'Acme Corp', isReadable: true };
  const client = { _id: 'c1', name: 'Acme Corp', profile: { pan: 'ABCDE1234F' }, requiredDocs: ['PAN_CARD'], receivedDocs: [] };
  const result = verifyInboundDoc({ classification, expectedDocs: ['PAN_CARD'], client });
  assert.equal(result.docStatus, 'received');
  assert.equal(result.verification.status, 'matched');
});

test('verifyInboundDoc marks low-confidence doc as needs_review', () => {
  const classification = { docType: 'PAN_CARD', confidence: 0.45, extractedId: 'ABCDE1234F', holderName: 'Acme', isReadable: true };
  const client = { _id: 'c2', name: 'Acme', profile: { pan: 'ABCDE1234F' }, requiredDocs: ['PAN_CARD'], receivedDocs: [] };
  const result = verifyInboundDoc({ classification, expectedDocs: ['PAN_CARD'], client });
  assert.equal(result.verification.status, 'needs_review');
});

test('verifyInboundDoc marks unrequested valid doc as unexpected', () => {
  const classification = { docType: 'GST_CERTIFICATE', confidence: 0.95, extractedId: '', holderName: '', isReadable: true };
  const client = { _id: 'c3', name: 'Acme', requiredDocs: ['PAN_CARD'], receivedDocs: [] };
  const result = verifyInboundDoc({ classification, expectedDocs: ['PAN_CARD'], client });
  assert.equal(result.docStatus, 'received');
  assert.equal(result.verification.status, 'unexpected');
});

test('verifyInboundDoc marks unreadable file as unrecognized', () => {
  const classification = { docType: 'OTHER', confidence: 0.1, extractedId: '', holderName: '', isReadable: false };
  const client = { _id: 'c4', name: 'Test', requiredDocs: ['PAN_CARD'], receivedDocs: [] };
  const result = verifyInboundDoc({ classification, expectedDocs: ['PAN_CARD'], client });
  assert.equal(result.verification.status, 'unrecognized');
});

test('verifyInboundDoc rejects PAN with high-confidence ID mismatch', () => {
  const classification = { docType: 'PAN_CARD', confidence: 0.91, extractedId: 'ZZZZZ9999Z', holderName: 'Test', isReadable: true };
  const client = { _id: 'c5', name: 'Test', profile: { pan: 'ABCDE1234F' }, requiredDocs: ['PAN_CARD'], receivedDocs: [] };
  const result = verifyInboundDoc({ classification, expectedDocs: ['PAN_CARD'], client });
  assert.equal(result.docStatus, 'rejected');
  assert.equal(result.verification.status, 'identity_mismatch');
});

test('verifyInboundDoc does not reject PAN with invalid format', () => {
  const classification = { docType: 'PAN_CARD', confidence: 0.95, extractedId: 'INVALID123', holderName: 'Test', isReadable: true };
  const client = { _id: 'c6', name: 'Test', profile: { pan: 'ABCDE1234F' }, requiredDocs: ['PAN_CARD'], receivedDocs: [] };
  const result = verifyInboundDoc({ classification, expectedDocs: ['PAN_CARD'], client });
  assert.equal(result.verification.status, 'matched');
});

test('verifyInboundDoc rejects GSTIN with high confidence and valid format mismatch', () => {
  const classification = { docType: 'GST_CERTIFICATE', confidence: 0.88, extractedId: '29ZZZZZ9999ZZZZ', holderName: 'Another Co', isReadable: true };
  const client = { _id: 'c7', name: 'Another Co', profile: { gstin: '29AAECS8741R1ZM' }, requiredDocs: ['GST_CERTIFICATE'], receivedDocs: [] };
  const result = verifyInboundDoc({ classification, expectedDocs: ['GST_CERTIFICATE'], client });
  assert.equal(result.docStatus, 'rejected');
  assert.equal(result.verification.status, 'identity_mismatch');
});

test('verifyInboundDoc does not reject when profile lacks ID', () => {
  const classification = { docType: 'PAN_CARD', confidence: 0.95, extractedId: 'ZZZZZ9999Z', holderName: 'Test', isReadable: true };
  const client = { _id: 'c8', name: 'Test', profile: {}, requiredDocs: ['PAN_CARD'], receivedDocs: [] };
  const result = verifyInboundDoc({ classification, expectedDocs: ['PAN_CARD'], client });
  assert.equal(result.verification.status, 'matched');
});

test('verifyInboundDoc marks as needs_review when holder name mismatches', () => {
  const classification = { docType: 'PAN_CARD', confidence: 0.88, extractedId: 'ABCDE1234F', holderName: 'Different Person', isReadable: true };
  const client = { _id: 'c9', name: 'Acme Corporation', profile: { pan: 'ABCDE1234F' }, requiredDocs: ['PAN_CARD'], receivedDocs: [] };
  const result = verifyInboundDoc({ classification, expectedDocs: ['PAN_CARD'], client });
  assert.equal(result.verification.status, 'needs_review');
});

test('buildDocReply thanks for expected doc with no pending', () => {
  const text = buildDocReply({ clientName: 'Acme', customDocTypes: [], docType: 'PAN_CARD', verification: { status: 'matched' }, pendingDocs: [] });
  assert.match(text, /Thank you Acme/);
  assert.match(text, /received your PAN Card/i);
});

test('buildDocReply lists remaining docs when any pending', () => {
  const text = buildDocReply({ clientName: 'Acme', customDocTypes: [], docType: 'PAN_CARD', verification: { status: 'matched' }, pendingDocs: ['GST_CERTIFICATE', 'BANK_STATEMENT'] });
  assert.match(text, /We still need/);
  assert.match(text, /GST Certificate/);
  assert.match(text, /Bank Statement/);
});

test('buildDocReply caps list at 3 + more', () => {
  const text = buildDocReply({ clientName: 'Acme', customDocTypes: [], docType: 'PAN_CARD', verification: { status: 'matched' }, pendingDocs: ['PAN_CARD', 'GST_CERTIFICATE', 'BANK_STATEMENT', 'AADHAR_CARD'] });
  assert.match(text, /and 1 more/);
});

test('buildDocReply explains identity mismatch', () => {
  const text = buildDocReply({ clientName: 'Acme', customDocTypes: [], docType: 'PAN_CARD', verification: { status: 'identity_mismatch' }, pendingDocs: [] });
  assert.match(text, /does not match.*Acme/i);
});

test('buildDocReply for unrecognized file', () => {
  const text = buildDocReply({ clientName: 'Acme', customDocTypes: [], docType: 'OTHER', verification: { status: 'unrecognized' }, pendingDocs: ['PAN_CARD'] });
  assert.match(text, /could not read.*resend.*PDF/);
});

test('whatsappFileInfo derives extension from MIME when no filename', () => {
  const info = whatsappFileInfo({ file: { buffer: Buffer.from('x'), mimeType: 'application/pdf' }, mediaId: 'med1' });
  assert.match(info.originalname, /whatsapp-med1\.pdf$/);
  assert.equal(info.mimetype, 'application/pdf');
});

test('whatsappFileInfo uses declared filename when present', () => {
  const info = whatsappFileInfo({ inbound: { filename: 'my_pan.pdf' }, file: { buffer: Buffer.from('x'), mimeType: 'application/pdf' }, mediaId: 'med2' });
  assert.equal(info.originalname, 'my_pan.pdf');
});

test('whatsappFileInfo returns null for missing extension', () => {
  const info = whatsappFileInfo({ file: { buffer: Buffer.from('x'), mimeType: 'application/octet-stream' }, mediaId: 'med3' });
  assert.equal(info, null);
});