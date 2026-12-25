// Durable CA reminder worker. One queue handles scan ticks and per-client send
// jobs. CaJobRun keeps a visible record of every attempt.
import CaClient from '../models/CaClient.js';
import CaSettings from '../models/CaSettings.js';
import CaJobRun from '../models/CaJobRun.js';
import { caReminderQueue } from '../config/queue.js';
import { isReminderDue } from '../services/caCore.js';
import { scanCaReminders, sendCaDocReminder } from '../services/caReminders.js';
import { scanDeadlineReminders } from '../services/caDeadlines.js';
import { scanEscalations } from '../services/caEscalations.js';
import { scanDueTaskNotifications, scanAndCreateFilingTasks } from '../services/caTasks.js';
import { processCaRecurringInvoice, scanCaRecurringInvoices } from '../services/caRecurringInvoices.js';
import { scanCaInvoicePaymentReminders, sendCaInvoicePaymentReminder } from '../services/caInvoiceReminders.js';
import { incrementJobCounter } from '../utils/metrics.js';
import { logger } from '../utils/logger.js';

const startRun = async (job) => CaJobRun.create({
  queue: 'caReminders',
  jobId: String(job.id),
  type: job.name,
  owner: job.data?.owner || null,
  attemptsMade: Number(job.attemptsMade || 0),
});

const finishRun = async (run, status, { result = null, error = '' } = {}) => {
  await CaJobRun.updateOne(
    { _id: run._id },
    { $set: { status, result, error: String(error || '').slice(0, 1000), finishedAt: new Date() } },
  );
};

const withRun = async (job, handler) => {
  const run = await startRun(job);
  try {
    const result = await handler();
    await finishRun(run, 'completed', { result });
    incrementJobCounter('caReminders', 'completed');
    return result;
  } catch (error) {
    await finishRun(run, 'failed', { error: error?.message || String(error) });
    incrementJobCounter('caReminders', 'failed');
    throw error;
  }
};

caReminderQueue.process('scan', 1, (job) => withRun(job, () => scanCaReminders()));

caReminderQueue.process('send', 5, (job) => withRun(job, async () => {
  const { owner, clientId } = job.data || {};
  if (!owner || !clientId) throw new Error('Reminder job is missing owner or client');
  const client = await CaClient.findOne({ _id: clientId, owner });
  if (!client) return { skipped: 'client-not-found' };
  const settings = await CaSettings.findOne({ owner });
  if (!settings) return { skipped: 'settings-not-found' };
  if (!isReminderDue(client, Date.now())) return { skipped: 'not-due' };
  return sendCaDocReminder({ owner, client, settings });
}));

caReminderQueue.process('task-due', 1, (job) => withRun(job, () => scanDueTaskNotifications()));

caReminderQueue.process('filing-task-scan', 1, (job) => withRun(job, () => scanAndCreateFilingTasks()));

caReminderQueue.process('deadline-remind', 1, (job) => withRun(job, () => scanDeadlineReminders()));

caReminderQueue.process('escalate', 1, (job) => withRun(job, () => scanEscalations()));

caReminderQueue.process('recurring-invoice-scan', 1, (job) => withRun(job, () => scanCaRecurringInvoices()));

caReminderQueue.process('recurring-generate', 2, (job) => withRun(job, async () => {
  const { scheduleId } = job.data || {};
  if (!scheduleId) throw new Error('Recurring invoice job is missing a schedule');
  return processCaRecurringInvoice({ scheduleId });
}));

caReminderQueue.process('invoice-payment-remind-scan', 1, (job) => withRun(job, () => scanCaInvoicePaymentReminders({ queue: caReminderQueue })));

caReminderQueue.process('invoice-payment-remind-send', 5, (job) => withRun(job, async () => {
  const { owner, invoiceId, reminderKey } = job.data || {};
  if (!owner || !invoiceId || !reminderKey) throw new Error('Invoice payment reminder is missing its invoice or reminder key');
  return sendCaInvoicePaymentReminder({ owner, invoiceId, reminderKey });
}));

caReminderQueue.on('failed', (job, error) => {
  logger.error('ca_reminder_job_failed', {
    queue: 'caReminders',
    jobId: job?.id ?? null,
    jobName: job?.name ?? null,
    error: error?.message || String(error),
  });
});

export default caReminderQueue;
