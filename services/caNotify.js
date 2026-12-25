import { randomUUID } from 'node:crypto';
import CaNotification from '../models/CaNotification.js';
import CaNotificationDelivery from '../models/CaNotificationDelivery.js';
import CaNotificationPreference from '../models/CaNotificationPreference.js';
import User from '../models/User.js';
import { sendWorkflowEmail } from '../config/sendEmail.js';
import { channelsForNotification } from './caNotificationPreferences.js';
import { logger } from '../utils/logger.js';
import { sendCaPush } from './caWebPush.js';

/**
 * Record an in-app notification for a workspace member. Never notifies the
 * person who caused the event, and never throws into the caller's request.
 */
export const notifyCa = async ({ owner, recipient, actor = null, client = null, engagementId = null, type, message, link = '', dedupeKey = null }) => {
  if (!owner || !recipient || !type || !message) return { skipped: true };
  if (String(recipient) === String(actor)) return { skipped: 'self' };
  try {
    const preference = await CaNotificationPreference.findOne({ owner, recipient }).select('events').lean();
    const channels = channelsForNotification(preference?.events, type);
    if (!channels.inApp && !channels.email) return { skipped: 'preferences' };

    let inAppCreated = false;
    let inAppDuplicate = false;
    if (channels.inApp) {
      try {
        await CaNotification.create({
          owner,
          recipient,
          actor: actor || null,
          client: client || null,
          engagementId: engagementId || null,
          type,
          message: String(message).slice(0, 200),
          link: String(link || '').slice(0, 300),
          ...(dedupeKey ? { dedupeKey: String(dedupeKey).slice(0, 120) } : {}),
        });
        inAppCreated = true;
      } catch (error) {
        if (dedupeKey && error?.code === 11000) inAppDuplicate = true;
        else throw error;
      }
    }

    let emailSent = false;
    let emailDuplicate = false;
    let pushSent = 0;
    if (channels.push) {
      const result = await sendCaPush({ owner, recipient, notification: { type, message, link } });
      pushSent = result.sent || 0;
    }
    if (channels.email) {
      const user = await User.findById(recipient).select('email').lean();
      const emailKey = String(dedupeKey || `${type}:${randomUUID()}`).slice(0, 160);
      const deliveryKey = { owner, recipient, dedupeKey: emailKey, channel: 'email' };
      let claimed = false;
      try {
        await CaNotificationDelivery.create({ ...deliveryKey, type, status: 'sending' });
        claimed = true;
      } catch (error) {
        if (error?.code === 11000) {
          const retry = await CaNotificationDelivery.findOneAndUpdate(
            { ...deliveryKey, status: 'failed' },
            { $set: { status: 'sending', error: '' } },
            { new: true },
          ).lean();
          claimed = Boolean(retry);
          emailDuplicate = !claimed;
        } else throw error;
      }
      if (claimed) {
        try {
          const delivery = await sendWorkflowEmail({
            to: user?.email || '',
            subject: `CA notification: ${String(type).replaceAll('.', ' ')}`,
            text: `${String(message).slice(0, 1000)}${link ? `\n\nOpen: ${String(link).slice(0, 300)}` : ''}`,
          });
          emailSent = Boolean(delivery?.sent);
          await CaNotificationDelivery.updateOne(
            deliveryKey,
            { $set: { status: emailSent ? 'sent' : 'failed', error: delivery?.skipped || '' } },
          );
        } catch (error) {
          await CaNotificationDelivery.updateOne(
            { ...deliveryKey, status: 'sending' },
            { $set: { status: 'failed', error: String(error?.message || error).slice(0, 500) } },
          );
          logger.error('ca_notification_email_failed', { error: error?.message || String(error), type });
        }
      }
    }
    if (inAppCreated || emailSent || pushSent) return { created: true, emailSent, pushSent };
    if (inAppDuplicate || emailDuplicate) return { skipped: 'duplicate' };
    return { skipped: channels.email ? 'email-unavailable' : 'error' };
  } catch (error) {
    logger.error('ca_notification_failed', { error: error?.message || String(error), type });
    return { skipped: 'error' };
  }
};
