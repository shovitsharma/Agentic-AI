import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { normalizePhoneNumber } from '../utils/phone.js';
import { verifyWhatsAppWebhookSignature } from '../utils/whatsappWebhookSignature.js';
import { decryptFlowData, encryptFlowResponse } from '../utils/whatsappFlowCrypto.js';

test('normalizes local WhatsApp contacts using the workspace default country code', () => {
  assert.equal(normalizePhoneNumber('98765 43210', '91'), '+919876543210');
  assert.equal(normalizePhoneNumber('(415) 555-2671', '1'), '+14155552671');
});

test('preserves international numbers and rejects malformed input', () => {
  assert.equal(normalizePhoneNumber('+14155552671'), '+14155552671');
  assert.equal(normalizePhoneNumber('012345'), null);
  assert.equal(normalizePhoneNumber('not-a-number'), null);
});

test('accepts only a valid raw-body WhatsApp webhook signature', () => {
  const body = Buffer.from('{"entry":[{"id":"123"}]}');
  const secret = 'test-app-secret';
  const valid = 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
  assert.equal(verifyWhatsAppWebhookSignature(body, valid, secret), true);
  assert.equal(verifyWhatsAppWebhookSignature(Buffer.from('{"entry":[]}'), valid, secret), false);
  assert.equal(verifyWhatsAppWebhookSignature(body, 'sha256=' + '0'.repeat(64), secret), false);
  assert.equal(verifyWhatsAppWebhookSignature(body, valid, ''), false);
});

test('round-trips encrypted WhatsApp Flow data exchange payloads', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const aesKey = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-128-gcm', aesKey, iv, { authTagLength: 16 });
  const encryptedData = Buffer.concat([cipher.update(JSON.stringify({ action: 'INIT', flow_token: 'flow-token' }), 'utf8'), cipher.final()]);
  const payload = {
    encrypted_aes_key: crypto.publicEncrypt({ key: publicKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256', mgf1Hash: 'sha256' }, aesKey).toString('base64'),
    encrypted_flow_data: Buffer.concat([encryptedData, cipher.getAuthTag()]).toString('base64'),
    initial_vector: iv.toString('base64'),
  };
  const decrypted = decryptFlowData(payload, privateKey);
  assert.deepEqual(decrypted.data, { action: 'INIT', flow_token: 'flow-token' });
  const encryptedResponse = encryptFlowResponse({ version: '3.0', data: { status: 'active' } }, decrypted.aesKey, decrypted.requestIv);
  const flippedIv = Buffer.from(iv);
  for (let index = 0; index < flippedIv.length; index += 1) flippedIv[index] = (~flippedIv[index]) & 0xff;
  const responseBytes = Buffer.from(encryptedResponse, 'base64');
  const decipher = crypto.createDecipheriv('aes-128-gcm', aesKey, flippedIv, { authTagLength: 16 });
  decipher.setAuthTag(responseBytes.subarray(-16));
  const response = JSON.parse(Buffer.concat([decipher.update(responseBytes.subarray(0, -16)), decipher.final()]).toString('utf8'));
  assert.deepEqual(response, { version: '3.0', data: { status: 'active' } });
});
