import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';

export const isPublicAddress = (address) => {
  const version = net.isIP(address);
  if (version === 4) {
    const [a, b] = address.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || b === 0)) || (a === 198 && (b === 18 || b === 19)));
  }
  if (version === 6) {
    const value = address.toLowerCase();
    return value !== '::' && value !== '::1' && !value.startsWith('fc') && !value.startsWith('fd') &&
      !/^fe[89ab]/.test(value) && !value.startsWith('ff') && !value.startsWith('::ffff:');
  }
  return false;
};

export const validateCaWebhookUrl = async (value) => {
  let url;
  try { url = new URL(String(value || '').trim()); } catch { return false; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port && url.port !== '443') return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!host.includes('.') || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return false;
  if (net.isIP(host)) return isPublicAddress(host);
  try {
    const addresses = await dns.lookup(host, { all: true, verbatim: true });
    return addresses.length > 0 && addresses.every(({ address }) => isPublicAddress(address));
  } catch { return false; }
};

export const signCaWebhook = (secret, timestamp, body) => crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');

export const verifyCaWebhookSignature = ({ secret, timestamp, body, signature, now = Date.now(), maxSkewSeconds = 300 }) => {
  const seconds = Number(timestamp);
  if (!Number.isInteger(seconds) || Math.abs(Math.floor(now / 1000) - seconds) > maxSkewSeconds) return false;
  const supplied = String(signature || '').replace(/^sha256=/, '');
  if (!/^[a-f0-9]{64}$/i.test(supplied)) return false;
  const expected = signCaWebhook(secret, timestamp, body);
  const left = Buffer.from(supplied, 'hex'); const right = Buffer.from(expected, 'hex');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
};

export const postSignedCaWebhook = async ({ url, secret, event, eventId, payload, fetchImpl = globalThis.fetch, validateUrl = validateCaWebhookUrl, now = Date.now() }) => {
  if (!await validateUrl(url)) throw new Error('Webhook URL failed public HTTPS validation');
  const timestamp = String(Math.floor(now / 1000));
  const body = JSON.stringify(payload);
  const signature = signCaWebhook(secret, timestamp, body);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetchImpl(url, {
      method: 'POST', signal: controller.signal, redirect: 'manual',
      headers: { 'content-type': 'application/json', 'user-agent': 'Tezcall-Webhooks/1.0',
        'x-tezcall-event': event, 'x-tezcall-event-id': eventId,
        'x-tezcall-timestamp': timestamp, 'x-tezcall-signature': `sha256=${signature}` },
      body,
    });
    return { status: response.status, ok: response.ok, timestamp, body };
  } finally { clearTimeout(timeout); }
};
