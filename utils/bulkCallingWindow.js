export const BULK_CALLING_WINDOW = Object.freeze({ start: '09:00', end: '21:00' });

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/**
 * Normalize a bulk campaign window. Any valid HH:mm interval is accepted
 * (including overnight, e.g. 22:00–06:00) — calling hours are metadata only
 * and never block dialing. Missing endpoints default to 09:00–21:00.
 */
export const normalizeBulkCallingWindow = (window = {}) => {
  const rawStart = window?.start || BULK_CALLING_WINDOW.start;
  const rawEnd = window?.end || BULK_CALLING_WINDOW.end;

  if (!TIME_RE.test(rawStart) || !TIME_RE.test(rawEnd)) {
    throw new Error('callingWindow start/end must be HH:mm (24h).');
  }

  if (rawStart === rawEnd) {
    throw new Error('callingWindow start and end must differ.');
  }

  return { start: rawStart, end: rawEnd };
};
