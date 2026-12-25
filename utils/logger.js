// Structured logging with request IDs.
// Every line is a JSON object so staging errors can be traced from the
// X-Request-Id response header straight into the log stream.
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';

const requestStore = new AsyncLocalStorage();
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const levelThreshold = () => LEVELS[String(process.env.LOG_LEVEL || 'info').toLowerCase()] ?? LEVELS.info;

let errorReporter = null;
let reportedThisMinute = 0;
let minuteStartedAt = 0;

export const newRequestId = () => crypto.randomUUID();
export const currentRequestId = () => requestStore.getStore()?.requestId || null;
export const runWithRequestId = (requestId, callback) => requestStore.run({ requestId }, callback);

/** Optional hook (e.g. a future Sentry adapter) for error tracking. */
export const setErrorReporter = (reporter) => {
  errorReporter = typeof reporter === 'function' ? reporter : null;
};

const write = (level, message, fields = {}) => {
  if (LEVELS[level] < levelThreshold()) return null;
  const entry = {
    level,
    time: new Date().toISOString(),
    message,
    requestId: currentRequestId(),
    ...fields,
  };
  const line = JSON.stringify(entry);
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
  return entry;
};

export const logger = {
  debug: (message, fields) => write('debug', message, fields),
  info: (message, fields) => write('info', message, fields),
  warn: (message, fields) => write('warn', message, fields),
  error: (message, fields) => write('error', message, fields),
};

const shouldForward = () => {
  const now = Date.now();
  if (now - minuteStartedAt > 60_000) {
    minuteStartedAt = now;
    reportedThisMinute = 0;
  }
  if (reportedThisMinute >= 20) return false;
  reportedThisMinute += 1;
  return true;
};

const forwardToWebhook = (payload) => {
  const url = String(process.env.ERROR_WEBHOOK_URL || '').trim();
  if (!url || !shouldForward()) return;
  const body = JSON.stringify(payload);
  Promise.resolve()
    .then(() => fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    }))
    .catch((error) => console.error(JSON.stringify({
      level: 'warn',
      time: new Date().toISOString(),
      message: 'error_report_failed',
      error: error?.message || String(error),
    })));
};

/** Log an error with its request ID and optionally forward it to error tracking. */
export const captureError = (error, fields = {}) => {
  const normalized = error instanceof Error ? error : new Error(String(error));
  const entry = logger.error(normalized.message || 'Unhandled error', {
    ...fields,
    error: { name: normalized.name, message: normalized.message, stack: normalized.stack },
  });
  if (errorReporter) {
    try {
      errorReporter(normalized, fields);
    } catch (reporterError) {
      logger.warn('error_reporter_failed', { error: reporterError?.message || String(reporterError) });
    }
  }
  forwardToWebhook({
    level: 'error',
    time: new Date().toISOString(),
    message: normalized.message || 'Unhandled error',
    requestId: currentRequestId(),
    ...fields,
    error: { name: normalized.name, message: normalized.message, stack: normalized.stack },
  });
  return entry;
};
