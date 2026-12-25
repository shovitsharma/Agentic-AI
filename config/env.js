// Central environment configuration and startup validation.
// The API must fail fast in staging/production when a required secret is
// missing, while local development keeps working with warnings only.

const ENVIRONMENTS = {
  dev: 'development',
  development: 'development',
  test: 'test',
  stage: 'staging',
  staging: 'staging',
  prod: 'production',
  production: 'production',
};

const PLACEHOLDER = /^(your[_-]|change[_-]?me|replace[_-]?me|secret[_-]?here|todo|xxx+|<.*>)$/i;

const REQUIRED_CORE = [
  { key: 'MONGODB_URI', hint: 'MongoDB connection string' },
  { key: 'ACCESS_TOKEN_KEY', hint: 'JWT signing key for access tokens' },
  { key: 'REFRESH_TOKEN_KEY', hint: 'JWT signing key for refresh tokens' },
  { key: 'FRONTEND_URL', hint: 'Comma-separated allowed browser origins' },
];

const REQUIRED_DEPLOYED = [
  { key: 'REDIS_HOST', hint: 'Redis host used by the durable reminder queue' },
];

// Optional integrations. Missing values disable the feature but never the API.
const INTEGRATIONS = [
  {
    group: 'Cloudinary document storage',
    keys: ['CLOUD_NAME', 'CLOUD_API_KEY', 'CLOUD_API_SECRET'],
  },
  {
    group: 'WhatsApp',
    keys: ['WA_APP_ID', 'WA_APP_SECRET'],
  },
  {
    group: 'Gemini AI',
    keys: ['GEMINI_API_KEY'],
  },
  {
    group: 'Razorpay payments',
    keys: ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET'],
  },
  {
    group: 'Email',
    keys: ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'EMAIL_FROM'],
  },
  {
    group: 'Client portal',
    keys: ['PORTAL_TOKEN_SECRET'],
  },
];

const valueOf = (env, key) => String(env[key] ?? '').trim();

export const getAppEnv = (env = process.env) => {
  const raw = String(env.APP_ENV || env.NODE_ENV || 'development').trim().toLowerCase();
  return ENVIRONMENTS[raw] || 'development';
};

export const isDeployedEnv = (env = process.env) => {
  const current = getAppEnv(env);
  return current === 'production' || current === 'staging';
};

export const legacyRoutesEnabled = (env = process.env) => {
  const raw = valueOf(env, 'LEGACY_ROUTES_ENABLED').toLowerCase();
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  // Legacy voice/WhatsApp product surfaces stay off unless explicitly enabled.
  return false;
};

const looksLikePlaceholder = (value) => PLACEHOLDER.test(value) || value.includes('your_') || value.includes('example.com');

/**
 * Validate the environment in memory. Returns a report instead of throwing so
 * tests and tooling can inspect it without a running process.
 */
export const validateEnv = (env = process.env) => {
  const appEnv = getAppEnv(env);
  const deployed = isDeployedEnv(env);
  const errors = [];
  const warnings = [];

  const check = (entry, list, severity) => {
    const value = valueOf(env, entry.key);
    if (!value) {
      list.push(`${entry.key} is required (${entry.hint}).`);
      return;
    }
    if (severity === 'error' && looksLikePlaceholder(value)) {
      list.push(`${entry.key} still contains a placeholder value.`);
    }
  };

  for (const entry of REQUIRED_CORE) check(entry, deployed ? errors : warnings, deployed ? 'error' : 'warn');
  if (deployed) {
    for (const entry of REQUIRED_DEPLOYED) check(entry, errors, 'error');
  } else {
    for (const entry of REQUIRED_DEPLOYED) check(entry, warnings, 'warn');
  }

  if (deployed) {
    for (const key of ['ACCESS_TOKEN_KEY', 'REFRESH_TOKEN_KEY']) {
      const value = valueOf(env, key);
      if (value && value.length < 32) errors.push(`${key} must be at least 32 characters in ${appEnv}.`);
    }
  } else {
    for (const key of ['ACCESS_TOKEN_KEY', 'REFRESH_TOKEN_KEY']) {
      const value = valueOf(env, key);
      if (value && value.length < 32) warnings.push(`${key} is short; use 32+ random characters before deploying.`);
    }
  }

  for (const integration of INTEGRATIONS) {
    const missing = integration.keys.filter((key) => !valueOf(env, key));
    if (missing.length && missing.length < integration.keys.length) {
      warnings.push(`${integration.group} is partially configured; missing ${missing.join(', ')}.`);
    }
  }

  return { appEnv, deployed, ok: errors.length === 0, errors, warnings, integrations: INTEGRATIONS };
};

/** Throw on invalid deployed configuration; never throw in local development. */
export const assertEnv = (env = process.env, { exitOnError = true } = {}) => {
  const report = validateEnv(env);
  for (const warning of report.warnings) console.warn(`[Config] ${warning}`);
  if (report.ok) {
    console.log(`[Config] ${report.appEnv} configuration OK`);
    return report;
  }
  const message = `[Config] Invalid ${report.appEnv} configuration:\n- ${report.errors.join('\n- ')}`;
  console.error(message);
  if (exitOnError && report.deployed) process.exit(1);
  return report;
};

const normalizeOrigin = (value) => String(value || '').trim().replace(/\/+$/, '');

export const getFrontendOrigins = (env = process.env) => {
  const configured = String(env.FRONTEND_URL || '')
    .split(',')
    .map(normalizeOrigin)
    .filter(Boolean);
  if (isDeployedEnv(env)) return configured;
  // Local development often runs the browser on 3000 or 3001; allow both even
  // when FRONTEND_URL points at just one of them.
  return [...new Set([...configured, 'http://localhost:3000', 'http://localhost:3001'])];
};

export const isOriginAllowed = (origin, env = process.env) => {
  if (!origin) return true; // server-to-server, curl, and webhooks have no Origin
  return getFrontendOrigins(env).includes(normalizeOrigin(origin));
};
