import DncEntry from "../models/DncEntry.js";
import CallLog from "../models/CallLogs.js";

// Shared pre-dial gates: DNC suppression and recency throttling. Used by
// batch ingest, the batch worker, and both schedulers so a number suppressed
// in one path is suppressed in all of them.
// NOTE: calling-hour windows are intentionally NOT enforced — calls go out
// 24/7. windowCheck below always reports open; the campaign's callingWindow
// is kept as metadata only.

export const getDncBlockedPhones = async (owner, phones) => {
  if (!phones || phones.length === 0) return new Set();
  const blocked = await DncEntry.find({ owner, phone: { $in: phones } })
    .select('phone')
    .lean();
  return new Set(blocked.map(b => b.phone));
};

export const getRecentlyCalledPhones = async (owner, phones, days) => {
  if (!phones || phones.length === 0 || !days || days <= 0) return new Set();
  const cutoff = new Date(Date.now() - days * 86400000);
  const recent = await CallLog.find({
    owner: String(owner),
    phone_number: { $in: phones },
    created_at: { $gte: cutoff }
  }).select('phone_number').lean();
  return new Set(recent.map(r => r.phone_number));
};

// Whether the campaign may dial right now. Calling hours are not enforced
// (24/7 dialing) — always open. Reason is human-readable for logs.
export const windowCheck = async () => ({ open: true });
