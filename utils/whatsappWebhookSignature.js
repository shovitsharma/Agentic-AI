import crypto from 'crypto';

export const verifyWhatsAppWebhookSignature = (rawBody, suppliedSignature, secret) => {
  if (!rawBody || !secret || typeof suppliedSignature !== 'string' || !suppliedSignature.startsWith('sha256=')) return false;
  const expected = `sha256=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`;
  const expectedBuffer = Buffer.from(expected, 'utf8');
  const suppliedBuffer = Buffer.from(suppliedSignature, 'utf8');
  return expectedBuffer.length === suppliedBuffer.length && crypto.timingSafeEqual(expectedBuffer, suppliedBuffer);
};
