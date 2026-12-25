import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTO_ACCEPT_CONFIDENCE,
  buildDocReply,
  GSTIN_PATTERN,
  HIGH_CONFIDENCE,
  holderNameMatches,
  PAN_PATTERN,
  resolveExpectedDocs,
  resolvePendingDocs,
  verifyInboundDoc,
  whatsappFileInfo,
} from '../services/caDocVerify.js';

test('PAN pattern accepts valid PANs', () => {
  assert.equal(PAN_PATTERN.test('ABCDE1234F'), true);
  assert.equal(PAN_PATTERN.test('ZZZZZ9999Z'), true);
  assert.equal(PAN_PATTERN.test('abcde1234f'), false);
  assert.equal(PAN_PATTERN.test('ABCDE12345'), false);
  assert.equal(PAN_PATTERN.test('ABC1234567'), false);
});

test('GSTIN pattern accepts valid GSTINs', () => {
  assert.equal(GSTIN_PATTERN.test('29ABCDE1234F1Z5'), true);
  assert.equal(GSTIN_PATTERN.test('07AAAAA0000A1ZA'), true);
  assert.equal(GSTIN_PATTERN.test('29abcde1234f1z5'), false);
  assert.equal(GSTIN_PATTERN.test('29ABCDE1234F1Z'), false);
  assert.equal(GSTIN_PATTERN.test('ABCDE1234F1Z5AA'), false);
});

test('holderNameMatches checks token overlap', () => {
  assert.equal(holderNameMatches('Ravi Kumar', 'Ravi Kumar'), true);
  assert.equal(holderNameMatches('Ravi Kumar Sharma', 'Ravi Kumar'), true);
  assert.equal(holderNameMatches('Kumar Ravi', 'Ravi Kumar'), true);
  assert.equal(holderNameMatches('Ravi', 'Ravi Kumar'), false); // single token insufficient
  assert.equal(holderNameMatches('Ankit Shah', 'Ravi Kumar'), false);
  assert.equal(holderNameMatches('', 'Ravi Kumar'), null);
  assert.equal(holderNameMatches('Ravi Kumar', ''), null);
});

test('whatsappFileInfo derives filename and mimetype from metadata', () => {
  const file = { buffer: Buffer.from('data'), mimeType: 'application/pdf' };
  const inbound = { filename: 'invoice.pdf', mime_type: 'application/pdf' };
  const info = whatsappFileInfo({ inbound, file, mediaId: 'abc123' });
  assert.equal(info.originalname, 'invoice.pdf');
  assert.equal(info.mimetype, 'application/pdf');
  assert.equal(info.size, 4);
});

test('whatsappFileInfo infers extension from MIME when filename is missing', () => {
  const file = { buffer: Buffer.from('xyz'), mimeType: 'image/jpeg' };
  const info = whatsappFileInfo({ inbound: {}, file, mediaId: 'media789' });
  assert.equal(info.originalname, 'whatsapp-media789.jpg');
  assert.equal(info.mimetype, 'image/jpeg');
});

test('whatsappFileInfo returns null when file is empty or no extension can be derived', () => {
  assert.equal(whatsappFileInfo({ inbound: {}, file: { buffer: Buffer.alloc(0), mimeType: 'application/pdf' }, mediaId: 'x' }), null);
  assert.equal(whatsappFileInfo({ inbound: {}, file: { buffer: Buffer.from('data'), mimeType: 'application/octet-stream' }, mediaId: 'y' }), null);
});

test('resolveExpectedDocs extracts documents from active executions', () => {
  const executions = [
    { documents: ['PAN_CARD', 'BANK_STATEMENT'], operation: 'op1' },
    { documents: ['GST_CERTIFICATE'], operation: 'op2' },
  ];
  const operations = [
    { _id: 'op1', goal: { kind: 'document_collection', documentType: 'AADHAR_CARD' } },
    { _id: 'op2', goal: { kind: 'payment_follow_up' } },
  ];
  const expected = resolveExpectedDocs({ executions, operations });
  assert.deepEqual(expected.sort(), ['AADHAR_CARD', 'BANK_STATEMENT', 'GST_CERTIFICATE', 'PAN_CARD']);
});

test('resolveExpectedDocs falls back to client missing docs when no executions exist', () => {
  const client = {
    requiredDocs: ['PAN_CARD', 'AADHAR_CARD', 'ITR'],
    receivedDocs: [{ docType: 'PAN_CARD', status: 'verified' }],
  };
  const expected = resolveExpectedDocs({ executions: [], operations: [], client });
  assert.deepEqual(expected.sort(), ['AADHAR_CARD', 'ITR']);
});

test('resolvePendingDocs scopes pending to active operations and excludes received docs', () => {
  const client = {
    requiredDocs: ['PAN_CARD', 'AADHAR_CARD', 'ELECTRICITY_BILL', 'RENT_AGREEMENT'],
    receivedDocs: [{ docType: 'PAN_CARD', status: 'received' }],
  };
  const executions = [{ operation: 'op1' }];
  const operations = [{ _id: 'op1', goal: { kind: 'document_collection', documentType: 'PAN_CARD' } }];

  // When operation requested PAN_CARD and PAN_CARD was received, pending is empty
  const pending = resolvePendingDocs({ executions, operations, client });
  assert.deepEqual(pending, []);

  // When operation requested PAN_CARD and GST_CERTIFICATE, and PAN_CARD was received
  const operations2 = [{ _id: 'op1', goal: { kind: 'document_collection', documents: ['PAN_CARD', 'GST_CERTIFICATE'] } }];
  const pending2 = resolvePendingDocs({ executions, operations: operations2, client });
  assert.deepEqual(pending2, ['GST_CERTIFICATE']);
});

test('verifyInboundDoc marks a requested readable doc as matched when confidence is high', () => {
  const classification = { docType: 'PAN_CARD', confidence: 0.9, extractedId: '', holderName: '', isReadable: true, reason: 'clear PAN card' };
  const client = { name: 'Ravi Kumar', profile: {} };
  const result = verifyInboundDoc({ classification, expectedDocs: ['PAN_CARD'], client });
  assert.equal(result.docStatus, 'received');
  assert.equal(result.verification.status, 'matched');
  assert.equal(result.replyKind, 'accepted');
});

test('verifyInboundDoc marks low-confidence doc as needs_review', () => {
  const classification = { docType: 'BANK_STATEMENT', confidence: 0.4, extractedId: '', holderName: '', isReadable: true, reason: 'blurry' };
  const client = { name: 'Ankit Shah', profile: {} };
  const result = verifyInboundDoc({ classification, expectedDocs: ['BANK_STATEMENT'], client });
  assert.equal(result.verification.status, 'needs_review');
  assert.equal(result.replyKind, 'accepted');
});

test('verifyInboundDoc marks unrequested doc as unexpected', () => {
  const classification = { docType: 'RENT_AGREEMENT', confidence: 0.95, extractedId: '', holderName: '', isReadable: true, reason: 'rental contract' };
  const client = { name: 'Client Name', profile: {} };
  const result = verifyInboundDoc({ classification, expectedDocs: ['PAN_CARD'], client });
  assert.equal(result.verification.status, 'unexpected');
  assert.equal(result.replyKind, 'unexpected');
});

test('verifyInboundDoc marks unreadable file as unrecognized', () => {
  const classification = { docType: 'OTHER', confidence: 0, extractedId: '', holderName: '', isReadable: false, reason: 'corrupted file' };
  const client = { name: 'Test', profile: {} };
  const result = verifyInboundDoc({ classification, expectedDocs: ['PAN_CARD'], client });
  assert.equal(result.verification.status, 'unrecognized');
  assert.equal(result.replyKind, 'unrecognized');
});

test('verifyInboundDoc rejects PAN with mismatched ID when confidence is high', () => {
  const classification = { docType: 'PAN_CARD', confidence: 0.95, extractedId: 'ABCDE1234F', holderName: 'Other Person', isReadable: true, reason: 'clear PAN' };
  const client = { name: 'Ravi Kumar', profile: { pan: 'ZZZZZ9999Z' } };
  const result = verifyInboundDoc({ classification, expectedDocs: ['PAN_CARD'], client });
  assert.equal(result.docStatus, 'rejected');
  assert.equal(result.verification.status, 'identity_mismatch');
  assert.equal(result.verification.idMatch, false);
  assert.equal(result.replyKind, 'identity_mismatch');
});

test('verifyInboundDoc does not reject when PAN format is invalid (treats as uncertain)', () => {
  const classification = { docType: 'PAN_CARD', confidence: 0.9, extractedId: 'INVALID', holderName: '', isReadable: true, reason: 'partial read' };
  const client = { name: 'Ravi', profile: { pan: 'ABCDE1234F' } };
  const result = verifyInboundDoc({ classification, expectedDocs: ['PAN_CARD'], client });
  assert.equal(result.verification.status, 'matched');
  assert.equal(result.verification.idMatch, null);
});

test('verifyInboundDoc does not reject when ID format is invalid even with mismatch', () => {
  const classification = { docType: 'PAN_CARD', confidence: 0.7, extractedId: 'WRONGW1234X', holderName: '', isReadable: true, reason: 'partial read' };
  const client = { name: 'Test', profile: { pan: 'ABCDE1234F' } };
  const result = verifyInboundDoc({ classification, expectedDocs: ['PAN_CARD'], client });
  // Invalid PAN format means identity check is not performed, confidence 0.7 >= 0.6 → matched
  assert.equal(result.verification.status, 'matched');
  assert.equal(result.verification.idMatch, null);
  assert.equal(result.replyKind, 'accepted');
});

test('verifyInboundDoc rejects GSTIN with mismatched ID when confidence is high', () => {
  const classification = { docType: 'GST_CERTIFICATE', confidence: 0.9, extractedId: '29ABCDE1234F1Z5', holderName: '', isReadable: true, reason: 'clear GST certificate' };
  const client = { name: 'Business', profile: { gstin: '07ZZZZZ0000Z1ZA' } };
  const result = verifyInboundDoc({ classification, expectedDocs: ['GST_CERTIFICATE'], client });
  assert.equal(result.docStatus, 'rejected');
  assert.equal(result.verification.status, 'identity_mismatch');
  assert.equal(result.replyKind, 'identity_mismatch');
});

test('verifyInboundDoc marks as needs_review when holder name mismatches', () => {
  const classification = { docType: 'PAN_CARD', confidence: 0.95, extractedId: 'ABCDE1234F', holderName: 'Different Person', isReadable: true, reason: 'clear' };
  const client = { name: 'Ravi Kumar', profile: { pan: 'ABCDE1234F' } };
  const result = verifyInboundDoc({ classification, expectedDocs: ['PAN_CARD'], client });
  assert.equal(result.verification.status, 'needs_review');
  assert.equal(result.verification.nameMatch, false);
  assert.equal(result.replyKind, 'accepted');
});

test('buildDocReply returns a thank-you message when matched with no pending docs', () => {
  const verification = { status: 'matched' };
  const reply = buildDocReply({ clientName: 'Ravi Kumar', customDocTypes: [], docType: 'PAN_CARD', verification, pendingDocs: [] });
  assert.match(reply, /Thank you Ravi Kumar/);
  assert.match(reply, /PAN Card/);
  assert.match(reply, /Nothing else is pending/);
});

test('buildDocReply lists remaining docs when some are still pending', () => {
  const verification = { status: 'matched' };
  const reply = buildDocReply({ clientName: 'Ankit', customDocTypes: [], docType: 'PAN_CARD', verification, pendingDocs: ['AADHAR_CARD', 'BANK_STATEMENT'] });
  assert.match(reply, /Thank you Ankit/);
  assert.match(reply, /still need/);
  assert.match(reply, /Aadhaar Card/);
  assert.match(reply, /Bank Statement/);
});

test('buildDocReply caps the document list at 3 items', () => {
  const verification = { status: 'matched' };
  const reply = buildDocReply({ clientName: 'Test', customDocTypes: [], docType: 'PAN_CARD', verification, pendingDocs: ['A', 'B', 'C', 'D', 'E'] });
  assert.match(reply, /and 2 more/);
});

test('buildDocReply asks to resend when doc is unrecognized', () => {
  const verification = { status: 'unrecognized' };
  const reply = buildDocReply({ clientName: 'Client', customDocTypes: [], docType: 'OTHER', verification, pendingDocs: ['PAN_CARD'] });
  assert.match(reply, /could not read it/);
  assert.match(reply, /resend PAN Card/);
});

test('buildDocReply explains identity mismatch', () => {
  const verification = { status: 'identity_mismatch' };
  const reply = buildDocReply({ clientName: 'Ravi Kumar', customDocTypes: [], docType: 'PAN_CARD', verification, pendingDocs: [] });
  assert.match(reply, /does not match the details/);
  assert.match(reply, /Ravi Kumar's own PAN Card/);
});

test('buildDocReply acknowledges unexpected document and lists pending docs', () => {
  const verification = { status: 'unexpected' };
  const reply = buildDocReply({ clientName: 'Client', customDocTypes: [], docType: 'RENT_AGREEMENT', verification, pendingDocs: ['PAN_CARD', 'ITR'] });
  assert.match(reply, /received your Rent Agreement/);
  assert.match(reply, /still need/);
  assert.match(reply, /PAN Card/);
  assert.match(reply, /ITR/);
});

test('buildDocReply handles unexpected doc with nothing pending', () => {
  const verification = { status: 'unexpected' };
  const reply = buildDocReply({ clientName: 'Client', customDocTypes: [], docType: 'INVOICE', verification, pendingDocs: [] });
  assert.match(reply, /received your INVOICE/); // docLabel returns uppercase
  assert.match(reply, /Nothing else is pending/);
});

test('confidence thresholds are sensible', () => {
  assert.equal(HIGH_CONFIDENCE, 0.85);
  assert.equal(AUTO_ACCEPT_CONFIDENCE, 0.6);
  assert.ok(HIGH_CONFIDENCE > AUTO_ACCEPT_CONFIDENCE);
});
