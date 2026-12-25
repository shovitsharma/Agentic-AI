export const CALL_RETRY_DEFAULTS = Object.freeze({
  enabled: false,
  maxRetries: 2,
  intervalMinutes: 30,
});

export const CALL_RETRY_LIMITS = Object.freeze({
  maxRetries: 10,
  intervalMinutes: 1440,
});

const integerInRange = (value, min, max, fallback) =>
  (Number.isInteger(value) ? Math.min(Math.max(value, min), max) : fallback);

// Campaigns snapshot the workspace retry setting when they are created, so a
// later settings change cannot silently alter a run that is already dialing.
export const buildCampaignRetryPolicy = (setting = {}) => ({
  enabled: setting?.enabled === true,
  max_attempts: integerInRange(
    setting?.maxRetries,
    0,
    CALL_RETRY_LIMITS.maxRetries,
    CALL_RETRY_DEFAULTS.maxRetries
  ),
  retry_interval_minutes: integerInRange(
    setting?.intervalMinutes,
    1,
    CALL_RETRY_LIMITS.intervalMinutes,
    CALL_RETRY_DEFAULTS.intervalMinutes
  ),
});
