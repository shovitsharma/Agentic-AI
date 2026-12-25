import CaClient from '../models/CaClient.js';
import CaEngagement from '../models/CaEngagement.js';
import CaInvoice from '../models/CaInvoice.js';
import CaRecurringInvoice from '../models/CaRecurringInvoice.js';
import CaRecurringInvoiceRun from '../models/CaRecurringInvoiceRun.js';
import { caReminderQueue } from '../config/queue.js';
import { allocateInvoiceNumber, normalizeInvoiceInput } from './caInvoices.js';
import { nextRecurringDate, normalizeRecurringInput, recurringDueDate, recurringPeriod } from './caRecurringInvoiceRules.js';

export const createCaRecurringInvoice = async ({ owner, clientId, engagementId = null, input, createdBy = null }) => {
  const client = await CaClient.findOne({ _id: clientId, owner, archivedAt: null }).select('_id').lean();
  if (!client) return { ok: false, error: 'Client not found' };
  if (engagementId && !await CaEngagement.exists({ _id: engagementId, owner, client: clientId, archivedAt: null })) return { ok: false, error: 'Engagement not found for this client' };
  const parsed = normalizeRecurringInput(input);
  if (!parsed.ok) return parsed;
  const schedule = await CaRecurringInvoice.create({ owner, client: clientId, engagementId, ...parsed.schedule, createdBy });
  return { ok: true, schedule };
};

export const processCaRecurringInvoice = async ({ scheduleId, now = new Date() }) => {
  const schedule = await CaRecurringInvoice.findOne({ _id: scheduleId, status: 'active', nextRunAt: { $lte: now } }).lean();
  if (!schedule) return { skipped: 'not-due-or-inactive' };
  const period = recurringPeriod(schedule.nextRunAt);
  let run;
  try {
    run = await CaRecurringInvoiceRun.findOneAndUpdate(
      { recurringInvoice: schedule._id, period },
      { $setOnInsert: { owner: schedule.owner, recurringInvoice: schedule._id, period, status: 'pending' }, $set: { attemptedAt: now } },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    ).lean();
  } catch (error) {
    if (error?.code !== 11000) throw error;
    run = await CaRecurringInvoiceRun.findOne({ recurringInvoice: schedule._id, period }).lean();
  }
  if (!run) throw new Error('Could not claim recurring invoice period');
  if (run.status === 'completed' && run.invoice) {
    const nextRunAt = nextRecurringDate(schedule.nextRunAt, schedule.frequency, schedule.dayOfMonth);
    await CaRecurringInvoice.updateOne(
      { _id: schedule._id, status: 'active', nextRunAt: schedule.nextRunAt },
      { $set: { nextRunAt, lastRunAt: now, lastInvoice: run.invoice } },
    );
    return { skipped: 'duplicate', invoiceId: run.invoice };
  }

  try {
    let invoice = await CaInvoice.findOne({ owner: schedule.owner, recurringInvoice: schedule._id, recurringPeriod: period }).lean();
    if (!invoice) {
      const { invoiceNumber, financialYear } = await allocateInvoiceNumber(schedule.owner, schedule.nextRunAt);
      const calculated = normalizeInvoiceInput({ items: schedule.items });
      if (!calculated.ok) throw new Error(calculated.error);
      try {
        invoice = await CaInvoice.create({
          owner: schedule.owner,
          client: schedule.client,
          engagementId: schedule.engagementId,
          recurringInvoice: schedule._id,
          recurringPeriod: period,
          invoiceNumber,
          financialYear,
          ...calculated.invoice,
          dueAt: recurringDueDate(schedule.nextRunAt, schedule.dueInDays),
          status: 'draft',
          createdBy: schedule.createdBy,
        });
      } catch (error) {
        if (error?.code !== 11000) throw error;
        invoice = await CaInvoice.findOne({ owner: schedule.owner, recurringInvoice: schedule._id, recurringPeriod: period });
      }
    }
    if (!invoice) throw new Error('Invoice generation did not return an invoice');
    await CaRecurringInvoiceRun.updateOne({ _id: run._id }, { $set: { status: 'completed', invoice: invoice._id, error: '' } });
    const nextRunAt = nextRecurringDate(schedule.nextRunAt, schedule.frequency, schedule.dayOfMonth);
    await CaRecurringInvoice.updateOne(
      { _id: schedule._id, status: 'active', nextRunAt: schedule.nextRunAt },
      { $set: { nextRunAt, lastRunAt: now, lastInvoice: invoice._id } },
    );
    return { created: true, invoiceId: invoice._id, period, nextRunAt };
  } catch (error) {
    await CaRecurringInvoiceRun.updateOne({ _id: run._id }, { $set: { status: 'failed', error: String(error?.message || error).slice(0, 500) } });
    throw error;
  }
};

export const scanCaRecurringInvoices = async ({ now = new Date(), limit = 200 } = {}) => {
  const schedules = await CaRecurringInvoice.find({ status: 'active', nextRunAt: { $lte: now } }).sort({ nextRunAt: 1 }).limit(limit).select('_id nextRunAt').lean();
  let queued = 0;
  for (const schedule of schedules) {
    const period = recurringPeriod(schedule.nextRunAt);
    const job = await caReminderQueue.add('recurring-generate', { scheduleId: String(schedule._id) }, {
      jobId: `ca-recurring:${schedule._id}:${period}`,
      removeOnComplete: { age: 3600, count: 5000 },
      removeOnFail: 100,
    });
    if (job && !job.finishedOn) queued += 1;
  }
  return { due: schedules.length, queued };
};
