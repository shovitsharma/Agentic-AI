import { normalizeInvoiceInput } from './caInvoices.js';

export const RECURRING_FREQUENCIES = ['monthly', 'quarterly', 'yearly'];

export const recurringPeriod = (value) => {
  const date = new Date(value);
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
};

export const nextRecurringDate = (value, frequency, dayOfMonth) => {
  const months = frequency === 'monthly' ? 1 : frequency === 'quarterly' ? 3 : frequency === 'yearly' ? 12 : 0;
  if (!months) throw new Error('Invalid recurring invoice frequency');
  const current = new Date(value);
  const targetMonth = current.getUTCMonth() + months;
  const targetYear = current.getUTCFullYear() + Math.floor(targetMonth / 12);
  const month = targetMonth % 12;
  const lastDay = new Date(Date.UTC(targetYear, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(targetYear, month, Math.min(dayOfMonth, lastDay), current.getUTCHours(), current.getUTCMinutes(), current.getUTCSeconds()));
};

export const recurringDueDate = (periodDate, dueInDays) => {
  const dueAt = new Date(periodDate);
  dueAt.setUTCDate(dueAt.getUTCDate() + dueInDays);
  return dueAt;
};

export const normalizeRecurringInput = (input = {}) => {
  const name = String(input.name || '').trim().slice(0, 120);
  if (!name) return { ok: false, error: 'Schedule name is required' };
  if (!RECURRING_FREQUENCIES.includes(input.frequency)) return { ok: false, error: 'Choose a valid recurring frequency' };
  const nextRunAt = input.nextRunAt ? new Date(input.nextRunAt) : null;
  if (!nextRunAt || !Number.isFinite(nextRunAt.getTime())) return { ok: false, error: 'Next invoice date is invalid' };
  const dayOfMonth = Number(input.dayOfMonth ?? nextRunAt.getUTCDate());
  if (!Number.isInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 31) return { ok: false, error: 'Invoice day must be from 1 to 31' };
  const dueInDays = Number(input.dueInDays ?? 14);
  if (!Number.isInteger(dueInDays) || dueInDays < 0 || dueInDays > 180) return { ok: false, error: 'Due days must be from 0 to 180' };
  const normalizedInvoice = normalizeInvoiceInput(input);
  if (!normalizedInvoice.ok) return normalizedInvoice;
  return {
    ok: true,
    schedule: {
      name,
      frequency: input.frequency,
      dayOfMonth,
      dueInDays,
      nextRunAt,
      items: normalizedInvoice.invoice.items.map(({ description, quantity, unitPricePaise, discountBps, taxBps }) => ({ description, quantity, unitPricePaise, discountBps, taxBps })),
    },
  };
};
