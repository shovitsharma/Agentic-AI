import DncEntry from "../models/DncEntry.js";
import { ErrorHandler } from "../errors/ErrorHandler.js";
import ErrorWrapper from "../errors/ErrorWrapper.js";
import { normalizePhoneNumber } from "../utils/phone.js";

export const listDnc = ErrorWrapper(async (req, res) => {
  const owner = req.user._id;
  const entries = await DncEntry.find({ owner }).sort({ addedAt: -1 }).lean();
  res.json({ success: true, data: { entries, total: entries.length } });
});

export const addDnc = ErrorWrapper(async (req, res) => {
  const owner = req.user._id;
  const { phone, reason } = req.body;
  const normalized = normalizePhoneNumber(phone);
  if (!normalized) throw new ErrorHandler(400, "Invalid phone number.");

  try {
    const entry = await DncEntry.create({
      owner,
      phone: normalized,
      reason: typeof reason === 'string' ? reason.slice(0, 280) : undefined,
      source: 'manual',
    });
    res.status(201).json({ success: true, data: entry });
  } catch (err) {
    if (err?.code === 11000) {
      return res.status(200).json({ success: true, message: "Number already on the list.", duplicate: true });
    }
    throw err;
  }
});

export const bulkAddDnc = ErrorWrapper(async (req, res) => {
  const owner = req.user._id;
  const { phones, reason } = req.body;
  const rawList = Array.isArray(phones)
    ? phones.flatMap(p => String(p ?? '').split(/[\n,;]+/))
    : typeof phones === 'string'
      ? phones.split(/[\n,;]+/)
      : [];
  if (rawList.length === 0 || rawList.length > 5000) {
    throw new ErrorHandler(400, "Provide 1-5000 phone numbers.");
  }

  const normalized = [...new Set(rawList.map(normalizePhoneNumber).filter(Boolean))];
  if (normalized.length === 0) throw new ErrorHandler(400, "No valid phone numbers found.");

  const docs = normalized.map(phone => ({
    owner,
    phone,
    reason: typeof reason === 'string' ? reason.slice(0, 280) : undefined,
    source: 'bulk',
  }));
  let added = 0;
  try {
    const result = await DncEntry.insertMany(docs, { ordered: false });
    added = result.length;
  } catch (err) {
    // ordered:false inserts the valid ones; duplicate-key errors carry the count.
    added = err?.result?.nInserted ?? 0;
    if (err?.code !== 11000 && !String(err?.message || '').includes('E11000')) throw err;
  }
  res.status(201).json({
    success: true,
    data: { added, duplicatesSkipped: normalized.length - added, total: normalized.length },
  });
});

export const removeDnc = ErrorWrapper(async (req, res) => {
  const owner = req.user._id;
  const { id } = req.params;
  const deleted = await DncEntry.findOneAndDelete({ _id: id, owner });
  if (!deleted) throw new ErrorHandler(404, "Number not found on your list.");
  res.json({ success: true, message: "Number removed from the do-not-call list." });
});
