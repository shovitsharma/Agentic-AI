import crypto from 'node:crypto';
import webpush from 'web-push';
import CaPushSubscription from '../models/CaPushSubscription.js';
import { decryptSecret, encryptSecret } from '../utils/vaultCrypto.js';
import { logger } from '../utils/logger.js';

const config = (env = process.env) => ({ publicKey: env.CA_VAPID_PUBLIC_KEY || '', privateKey: env.CA_VAPID_PRIVATE_KEY || '', subject: env.CA_VAPID_SUBJECT || 'mailto:support@tezcall.com' });
export const isCaWebPushEnabled = (env = process.env) => Boolean(config(env).publicKey && config(env).privateKey && env.VAULT_SECRET);
export const caWebPushPublicKey = (env = process.env) => isCaWebPushEnabled(env) ? config(env).publicKey : '';

const endpointHash = (endpoint) => crypto.createHash('sha256').update(String(endpoint)).digest('hex');
const isTrustedPushEndpoint = (endpoint) => {
  try {
    const url = new URL(endpoint);
    const host = url.hostname.toLowerCase();
    return url.protocol === 'https:' && !url.username && !url.password && [
      'fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com',
    ].includes(host) || (url.protocol === 'https:' && !url.username && !url.password && (host.endsWith('.push.apple.com') || host.endsWith('.notify.windows.com') || host.endsWith('.push.services.mozilla.com')));
  } catch { return false; }
};
const subscriptionInput = (input) => {
  const endpoint = String(input?.endpoint || '').trim();
  const p256dh = String(input?.keys?.p256dh || '').trim();
  const auth = String(input?.keys?.auth || '').trim();
  if (!isTrustedPushEndpoint(endpoint) || endpoint.length > 2048 || !p256dh || p256dh.length > 300 || !auth || auth.length > 300) return null;
  return { endpoint, p256dh, auth };
};

export const saveCaPushSubscription = async ({ owner, recipient, subscription, userAgent = '' }) => {
  if (!isCaWebPushEnabled()) return { enabled: false };
  const parsed = subscriptionInput(subscription);
  if (!parsed) return { enabled: true, error: 'Invalid push subscription' };
  const key = endpointHash(parsed.endpoint);
  await CaPushSubscription.findOneAndUpdate({ owner, recipient, endpointHash: key }, { $set: {
    endpointEncrypted: encryptSecret(parsed.endpoint), p256dhEncrypted: encryptSecret(parsed.p256dh), authEncrypted: encryptSecret(parsed.auth), userAgent: String(userAgent).slice(0, 300),
  } }, { upsert: true, new: true, setDefaultsOnInsert: true });
  return { enabled: true };
};

export const removeCaPushSubscription = async ({ owner, recipient, endpoint }) => CaPushSubscription.deleteOne({ owner, recipient, endpointHash: endpointHash(endpoint) });

export const sendCaPush = async ({ owner, recipient, notification }) => {
  if (!isCaWebPushEnabled()) return { sent: 0 };
  const vapid = config();
  webpush.setVapidDetails(vapid.subject, vapid.publicKey, vapid.privateKey);
  const rows = await CaPushSubscription.find({ owner, recipient }).lean();
  let sent = 0;
  for (const row of rows) {
    try {
      const subscription = { endpoint: decryptSecret(row.endpointEncrypted), keys: { p256dh: decryptSecret(row.p256dhEncrypted), auth: decryptSecret(row.authEncrypted) } };
      await webpush.sendNotification(subscription, JSON.stringify({ title: 'Tezcall CA workspace', body: String(notification.message || '').slice(0, 180), url: String(notification.link || '/dashboard/ca').startsWith('/') ? notification.link : '/dashboard/ca' }), { TTL: 60 * 60 });
      sent += 1;
      await CaPushSubscription.updateOne({ _id: row._id }, { $set: { lastUsedAt: new Date() } });
    } catch (error) {
      if ([404, 410].includes(error?.statusCode)) await CaPushSubscription.deleteOne({ _id: row._id });
      else logger.warn('ca_push_delivery_failed', { error: error?.message || String(error) });
    }
  }
  return { sent };
};

export { endpointHash, isTrustedPushEndpoint };
