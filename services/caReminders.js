// Document reminders run through the durable CA queue. For each workspace
// inside business hours, eligible clients get a WhatsApp template and/or call.
import CaClient from '../models/CaClient.js';
import CaSettings from '../models/CaSettings.js';
import { isReminderDue, isWithinBusinessHours, reminderJobId } from './caCore.js';
import { sendCaDocReminder } from './caReminderSend.js';
import { scanCaRecurringInvoices } from './caRecurringInvoices.js';
import { caReminderQueue } from '../config/queue.js';
import { scanCaInvoicePaymentReminders } from './caInvoiceReminders.js';

const MAX_PER_OWNER = Number(process.env.CA_REMINDER_BATCH || 25);

export { sendCaDocReminder };

const dueReminders = async ({ now = new Date(), limit = MAX_PER_OWNER } = {}) => {
  const workspaces = await CaSettings.find({}).select('owner timezone businessStart businessEnd channel voiceAgentId templates customDocTypes').lean();
  const rows = [];
  for (const settings of workspaces) {
    if (!isWithinBusinessHours(settings, now)) continue;
    // ponytail: per-workspace scan; add a compound index on
    // (owner, reminderConfig.active, lastRemindedAt) if workspaces grow past a few hundred.
    const clients = await CaClient.find({ owner: settings.owner, 'reminderConfig.active': true, archivedAt: null }).limit(limit).lean();
    for (const client of clients) {
      if (isReminderDue(client, now.getTime())) rows.push({ owner: settings.owner, client, settings });
    }
  }
  return rows;
};

// Queue path used in production. One send job per client per 15-minute slot;
// Bull dedupes by job id so concurrent scans cannot double-send.
export const scanCaReminders = async ({ now = new Date(), limit = MAX_PER_OWNER } = {}) => {
  const rows = await dueReminders({ now, limit });
  let queued = 0;
  for (const { owner, client } of rows) {
    const job = await caReminderQueue.add('send', { owner: String(owner), clientId: String(client._id) }, {
      jobId: reminderJobId(client._id, now),
      removeOnComplete: { age: 3600, count: 5000 },
      removeOnFail: 100,
    });
    if (job && !job.finishedOn) queued += 1;
  }
  return { due: rows.length, queued };
};

// Repeatable queue jobs replace the old in-process timer. Bull's job lock
// means only one worker processes a scan tick even with several API instances.
export const startCaReminderScheduler = async (intervalMs = 15 * 60 * 1000) => {
  try {
    await caReminderQueue.add('scan', {}, {
      jobId: 'ca-reminder-scan',
      repeat: { every: intervalMs },
      removeOnComplete: true,
      removeOnFail: 50,
    });
    await caReminderQueue.add('scan', {}, {
      jobId: 'ca-reminder-scan-startup',
      delay: 5000,
      removeOnComplete: true,
      removeOnFail: 50,
    });
    // Tasks coming due in the next day get one in-app notification each.
    await caReminderQueue.add('task-due', {}, {
      jobId: 'ca-task-due',
      repeat: { every: 60 * 60 * 1000 },
      removeOnComplete: true,
      removeOnFail: 50,
    });
    await caReminderQueue.add('task-due', {}, {
      jobId: 'ca-task-due-startup',
      delay: 30_000,
      removeOnComplete: true,
      removeOnFail: 50,
    });
    // Filing deadlines within 10 days auto-create tasks and notify CA staff.
    await caReminderQueue.add('filing-task-scan', {}, {
      jobId: 'ca-filing-task-scan',
      repeat: { every: 60 * 60 * 1000 },
      removeOnComplete: true,
      removeOnFail: 50,
    });
    await caReminderQueue.add('filing-task-scan', {}, {
      jobId: 'ca-filing-task-scan-startup',
      delay: 35_000,
      removeOnComplete: true,
      removeOnFail: 50,
    });
    // Compliance deadlines remind staff a week out and clients three days out.
    await caReminderQueue.add('deadline-remind', {}, {
      jobId: 'ca-deadline-remind',
      repeat: { every: 60 * 60 * 1000 },
      removeOnComplete: true,
      removeOnFail: 50,
    });
    await caReminderQueue.add('deadline-remind', {}, {
      jobId: 'ca-deadline-remind-startup',
      delay: 45_000,
      removeOnComplete: true,
      removeOnFail: 50,
    });
    // Overdue tasks and deadlines escalate to the owner and managers once.
    await caReminderQueue.add('escalate', {}, {
      jobId: 'ca-escalate',
      repeat: { every: 60 * 60 * 1000 },
      removeOnComplete: true,
      removeOnFail: 50,
    });
    await caReminderQueue.add('escalate', {}, {
      jobId: 'ca-escalate-startup',
      delay: 90_000,
      removeOnComplete: true,
      removeOnFail: 50,
    });
    await caReminderQueue.add('recurring-invoice-scan', {}, {
      jobId: 'ca-recurring-invoice-scan',
      repeat: { every: 15 * 60 * 1000 },
      removeOnComplete: true,
      removeOnFail: 50,
    });
    await caReminderQueue.add('recurring-invoice-scan', {}, {
      jobId: 'ca-recurring-invoice-scan-startup',
      delay: 60_000,
      removeOnComplete: true,
      removeOnFail: 50,
    });
    await caReminderQueue.add('invoice-payment-remind-scan', {}, {
      jobId: 'ca-invoice-payment-remind-scan',
      repeat: { every: 60 * 60 * 1000 },
      removeOnComplete: true,
      removeOnFail: 50,
    });
    await caReminderQueue.add('invoice-payment-remind-scan', {}, {
      jobId: 'ca-invoice-payment-remind-scan-startup',
      delay: 75_000,
      removeOnComplete: true,
      removeOnFail: 50,
    });
    console.log('[CA] reminder queue scheduled');
  } catch (error) {
    console.error('[CA] reminder scheduling failed:', error.message);
  }
};
