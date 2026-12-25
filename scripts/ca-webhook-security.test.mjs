import test from 'node:test';
import assert from 'node:assert/strict';
import { isPublicAddress, postSignedCaWebhook, signCaWebhook, validateCaWebhookUrl, verifyCaWebhookSignature } from '../services/caWebhookSecurity.js';

test('webhook signatures cover the timestamp and exact body and expire', () => {
  const secret = 'whsec_test_secret';
  const timestamp = '1793011200';
  const body = '{"id":"evt_1","event":"client.created"}';
  const signature = `sha256=${signCaWebhook(secret, timestamp, body)}`;
  const now = Number(timestamp) * 1000;
  assert.equal(verifyCaWebhookSignature({ secret, timestamp, body, signature, now }), true);
  assert.equal(verifyCaWebhookSignature({ secret, timestamp, body: `${body} `, signature, now }), false);
  assert.equal(verifyCaWebhookSignature({ secret, timestamp, body, signature, now: now + 301_000 }), false);
  assert.equal(verifyCaWebhookSignature({ secret, timestamp, body, signature: 'sha256=bad', now }), false);
});

test('signed webhook delivery sends a verifiable body and stable event identifier', async () => {
  const secret = 'whsec_delivery_secret'; const timestamp = '1793011200'; const now = Number(timestamp) * 1000;
  const payload = { id: 'evt_stable_1', event: 'client.created', data: { id: 'client_1' } };
  let captured;
  const result = await postSignedCaWebhook({
    url: 'https://hooks.example.com/ca', secret, event: payload.event, eventId: payload.id, payload, now,
    validateUrl: async () => true,
    fetchImpl: async (_url, options) => {
      captured = options;
      assert.equal(options.redirect, 'manual');
      assert.equal(options.headers['x-tezcall-event-id'], payload.id);
      assert.equal(options.headers['x-tezcall-signature'].startsWith('sha256='), true);
      assert.equal(verifyCaWebhookSignature({ secret, timestamp: options.headers['x-tezcall-timestamp'], body: options.body, signature: options.headers['x-tezcall-signature'], now }), true);
      return { ok: true, status: 204 };
    },
  });
  assert.equal(result.status, 204);
  assert.equal(JSON.parse(captured.body).id, payload.id);
});

test('webhook destinations reject private hosts and non-HTTPS URLs', async () => {
  assert.equal(isPublicAddress('8.8.8.8'), true);
  assert.equal(isPublicAddress('127.0.0.1'), false);
  assert.equal(isPublicAddress('10.20.30.40'), false);
  assert.equal(isPublicAddress('::1'), false);
  assert.equal(await validateCaWebhookUrl('http://example.com/hook'), false);
  assert.equal(await validateCaWebhookUrl('https://localhost/hook'), false);
  assert.equal(await validateCaWebhookUrl('https://127.0.0.1/hook'), false);
  assert.equal(await validateCaWebhookUrl('https://user:pass@example.com/hook'), false);
});
