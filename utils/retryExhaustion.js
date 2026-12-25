import CallLog from '../models/CallLogs.js';

/**
 * Record terminal retry exhaustion once. The guard keeps the scheduler's
 * minute-by-minute polling idempotent and preserves the original reason/time.
 */
export const markRetryExhausted = async ({ logId, attempts, reason }) => {
  const result = await CallLog.updateOne(
    { _id: logId, retry_exhausted: { $ne: true } },
    {
      $set: {
        retry_scheduled: true,
        retry_exhausted: true,
        retry_exhausted_at: new Date(),
        retry_exhausted_reason: reason,
        retry_attempts: attempts,
      },
    },
  );
  return result.modifiedCount === 1;
};
