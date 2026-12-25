import CaPushSubscription from '../models/CaPushSubscription.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import { caWebPushPublicKey, isCaWebPushEnabled, isTrustedPushEndpoint, removeCaPushSubscription, saveCaPushSubscription } from '../services/caWebPush.js';

export const getPushConfig = async (req, res) => res.json({ success: true, data: { enabled: isCaWebPushEnabled(), publicKey: caWebPushPublicKey(), devices: isCaWebPushEnabled() ? await CaPushSubscription.countDocuments({ owner: req.caOwner, recipient: req.user._id }) : 0 } });

export const subscribePush = async (req, res) => {
  if (!isCaWebPushEnabled()) throw new ErrorHandler(503, 'Push notifications are not configured on this server');
  const result = await saveCaPushSubscription({ owner: req.caOwner, recipient: req.user._id, subscription: req.body?.subscription, userAgent: req.get('user-agent') || '' });
  if (result.error) throw new ErrorHandler(400, result.error);
  res.status(201).json({ success: true, data: { subscribed: true } });
};

export const unsubscribePush = async (req, res) => {
  const endpoint = String(req.body?.endpoint || '').trim();
  if (!isTrustedPushEndpoint(endpoint) || endpoint.length > 2048) throw new ErrorHandler(400, 'Invalid push endpoint');
  await removeCaPushSubscription({ owner: req.caOwner, recipient: req.user._id, endpoint });
  res.json({ success: true, data: { subscribed: false } });
};
