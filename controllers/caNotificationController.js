import CaNotification from '../models/CaNotification.js';
import CaNotificationPreference from '../models/CaNotificationPreference.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import { CA_NOTIFICATION_TYPES, normalizeNotificationEvents } from '../services/caNotificationPreferences.js';
import { isCaWebPushEnabled } from '../services/caWebPush.js';

export const listNotifications = async (req, res) => {
  const filter = { owner: req.caOwner, recipient: req.user._id };
  const read = String(req.query.read || 'all');
  if (!['all', 'unread', 'read'].includes(read)) throw new ErrorHandler(400, 'Invalid notification read filter');
  if (read === 'unread') filter.readAt = null;
  if (read === 'read') filter.readAt = { $ne: null };
  const type = String(req.query.type || 'all');
  if (type !== 'all') {
    if (!CA_NOTIFICATION_TYPES.includes(type)) throw new ErrorHandler(400, 'Invalid notification type');
    filter.type = type;
  }
  const limit = Math.min(Math.max(parseInt(String(req.query.limit || '10'), 10) || 10, 1), 100);
  let before = req.query.before ? new Date(String(req.query.before)) : undefined;
  if (before && Number.isNaN(before.getTime())) throw new ErrorHandler(400, 'Invalid before cursor');
  if (before) {
    if (req.query.beforeId) {
      filter.$or = [
        { createdAt: { $lt: before } },
        { createdAt: before, _id: { $lt: String(req.query.beforeId) } },
      ];
    } else {
      filter.createdAt = { $lt: before };
    }
  }
  const [unread, notifications] = await Promise.all([
    CaNotification.countDocuments({ owner: req.caOwner, recipient: req.user._id, readAt: null }),
    CaNotification.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit + 1)
      .lean()
      .select('_id type message link readAt createdAt'),
  ]);
  const hasMore = notifications.length > limit;
  const page = hasMore ? notifications.slice(0, limit) : notifications;
  const nextCursor = page.length ? page[page.length - 1].createdAt : null;
  const nextBeforeId = page.length ? page[page.length - 1]._id : null;
  res.json({ success: true, data: { notifications: page, unread, nextCursor, nextBeforeId, hasMore } });
};

export const markNotificationsRead = async (req, res) => {
  const filter = { owner: req.caOwner, recipient: req.user._id, readAt: null };
  if (req.body?.id) filter._id = req.body.id;
  if (filter._id && !/^[a-f\d]{24}$/i.test(String(filter._id))) throw new ErrorHandler(400, 'Invalid notification ID');
  await CaNotification.updateMany(filter, { $set: { readAt: new Date() } });
  const unread = await CaNotification.countDocuments({ owner: req.caOwner, recipient: req.user._id, readAt: null });
  res.json({ success: true, data: { unread } });
};

export const getNotificationPreferences = async (req, res) => {
  const preference = await CaNotificationPreference.findOne({ owner: req.caOwner, recipient: req.user._id }).lean();
  const saved = new Map((preference?.events || []).map((row) => [row.type, row]));
  const events = CA_NOTIFICATION_TYPES.map((type) => ({ ...(saved.get(type) || { type, inApp: true, email: false }), push: saved.get(type)?.push === true }));
  res.json({ success: true, data: { events, pushAvailable: isCaWebPushEnabled() } });
};

export const updateNotificationPreferences = async (req, res) => {
  const parsed = normalizeNotificationEvents(req.body?.events);
  if (!parsed.ok) throw new ErrorHandler(400, parsed.error);
  const preference = await CaNotificationPreference.findOneAndUpdate(
    { owner: req.caOwner, recipient: req.user._id },
    { $set: { events: parsed.events } },
    { new: true, upsert: true, setDefaultsOnInsert: true, runValidators: true },
  ).lean();
  res.json({ success: true, data: { events: preference.events } });
};

