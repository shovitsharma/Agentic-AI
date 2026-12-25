import CaInvoiceSequence from '../models/CaInvoiceSequence.js';
import CaClient from '../models/CaClient.js';
import CaEngagement from '../models/CaEngagement.js';
import CaInvoice from '../models/CaInvoice.js';
import CaSettings from '../models/CaSettings.js';

const isIntegerIn = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
const roundBps = (amount, basisPoints) => Number((BigInt(amount) * BigInt(basisPoints) + 5000n) / 10000n);

export const financialYearLabel = (date = new Date(), timezone = 'Asia/Kolkata') => {
  const parts = new Intl.DateTimeFormat('en', { timeZone: timezone, year: 'numeric', month: 'numeric' }).formatToParts(date);
  const year = Number(parts.find((part) => part.type === 'year')?.value);
  const month = Number(parts.find((part) => part.type === 'month')?.value);
  const start = month >= 4 ? year : year - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
};

export const formatInvoiceNumber = (financialYear, sequence) => `INV/${financialYear}/${String(sequence).padStart(4, '0')}`;

export const normalizeInvoiceInput = (input = {}) => {
  if (!Array.isArray(input.items) || input.items.length < 1 || input.items.length > 50) return { ok: false, error: 'Add between 1 and 50 invoice items' };
  const items = [];
  for (const [index, row] of input.items.entries()) {
    const description = String(row?.description || '').trim().slice(0, 300);
    const quantity = Number(row?.quantity ?? 1);
    const unitPricePaise = Number(row?.unitPricePaise);
    const discountBps = Number(row?.discountBps ?? 0);
    const taxBps = Number(row?.taxBps ?? 0);
    if (!description) return { ok: false, error: `Item ${index + 1} needs a description` };
    if (!isIntegerIn(quantity, 1, 10000)) return { ok: false, error: `Item ${index + 1} quantity must be a whole number from 1 to 10000` };
    if (!isIntegerIn(unitPricePaise, 0, 1000000000)) return { ok: false, error: `Item ${index + 1} price must be a whole number of paise` };
    if (!isIntegerIn(discountBps, 0, 10000)) return { ok: false, error: `Item ${index + 1} discount must be 0 to 100 percent` };
    if (!isIntegerIn(taxBps, 0, 2800)) return { ok: false, error: `Item ${index + 1} tax must be 0 to 28 percent` };

    const subtotalPaise = quantity * unitPricePaise;
    const discountPaise = roundBps(subtotalPaise, discountBps);
    const taxablePaise = subtotalPaise - discountPaise;
    const taxPaise = roundBps(taxablePaise, taxBps);
    items.push({ description, quantity, unitPricePaise, discountBps, taxBps, subtotalPaise, discountPaise, taxablePaise, taxPaise, totalPaise: taxablePaise + taxPaise });
  }

  const subtotalPaise = items.reduce((sum, row) => sum + row.subtotalPaise, 0);
  const discountPaise = items.reduce((sum, row) => sum + row.discountPaise, 0);
  const taxablePaise = items.reduce((sum, row) => sum + row.taxablePaise, 0);
  const taxPaise = items.reduce((sum, row) => sum + row.taxPaise, 0);
  const dueAt = input.dueAt ? new Date(input.dueAt) : null;
  if (dueAt && !Number.isFinite(dueAt.getTime())) return { ok: false, error: 'Due date is invalid' };
  return {
    ok: true,
    invoice: {
      items,
      subtotalPaise,
      discountPaise,
      taxablePaise,
      taxPaise,
      totalPaise: taxablePaise + taxPaise,
      notes: String(input.notes || '').trim().slice(0, 3000),
      dueAt,
    },
  };
};

export const createCaInvoice = async ({ owner, clientId, engagementId = null, input, createdBy = null }) => {
  const client = await CaClient.findOne({ _id: clientId, owner, archivedAt: null }).select('_id branchId').lean();
  if (!client) return { ok: false, error: 'Client not found' };
  if (engagementId) {
    const engagement = await CaEngagement.exists({ _id: engagementId, owner, client: clientId, archivedAt: null });
    if (!engagement) return { ok: false, error: 'Engagement not found for this client' };
  }
  const normalized = normalizeInvoiceInput(input);
  if (!normalized.ok) return normalized;
  const { invoiceNumber, financialYear } = await allocateInvoiceNumber(owner);
  const invoice = await CaInvoice.create({
    owner,
    branchId: client.branchId || null,
    client: clientId,
    engagementId: engagementId || null,
    invoiceNumber,
    financialYear,
    ...normalized.invoice,
    createdBy,
  });
  return { ok: true, invoice };
};

export const allocateInvoiceNumber = async (owner, date = new Date()) => {
  const settings = await CaSettings.findOne({ owner }).select('timezone').lean();
  const financialYear = financialYearLabel(date, settings?.timezone || 'Asia/Kolkata');
  const filter = { owner, financialYear };
  let sequence;
  try {
    sequence = await CaInvoiceSequence.findOneAndUpdate(
      filter,
      { $inc: { nextNumber: 1 }, $setOnInsert: { owner, financialYear } },
      { new: true, upsert: true, setDefaultsOnInsert: true },
    ).lean();
  } catch (error) {
    if (error?.code !== 11000) throw error;
    sequence = await CaInvoiceSequence.findOneAndUpdate(filter, { $inc: { nextNumber: 1 } }, { new: true }).lean();
  }
  if (!sequence) throw new Error('Could not allocate an invoice number');
  return { invoiceNumber: formatInvoiceNumber(financialYear, sequence.nextNumber), financialYear };
};
