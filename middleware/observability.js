// Request IDs + access logs. The ID is echoed in the X-Request-Id response
// header so a user-facing error can be traced to one structured log line.
import { logger, newRequestId, runWithRequestId } from '../utils/logger.js';

const VALID_REQUEST_ID = /^[A-Za-z0-9._-]{8,128}$/;

const isHealthCheck = (path) => path === '/api/health' || path === '/health';

// Noisy endpoints that poll frequently — skip them unless explicitly enabled.
const NOISY_PATHS = new Set([
  '/api/ca/notifications',
  '/api/ca/meta',
  '/api/ca/clients',
  '/api/ca/operations',
  '/api/billing/packages',
]);

const shouldLogRequest = (path) => {
  if (isHealthCheck(path)) return false;
  if (process.env.LOG_REQUESTS === 'false') return false;
  if (NOISY_PATHS.has(path) && process.env.LOG_NOISY !== 'true') return false;
  return true;
};

export const requestContext = (req, res, next) => {
  const incoming = String(req.get('x-request-id') || '').trim();
  const requestId = VALID_REQUEST_ID.test(incoming) ? incoming : newRequestId();

  req.id = requestId;
  res.setHeader('X-Request-Id', requestId);

  runWithRequestId(requestId, () => {
    const startedAt = process.hrtime.bigint();
    let logged = false;

    const logRequest = (aborted) => {
      if (logged) return;
      logged = true;
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
      const fields = {
        method: req.method,
        path: req.originalUrl?.split('?')[0] || req.path,
        status: aborted ? 499 : res.statusCode,
        durationMs: Math.round(durationMs),
        ip: req.ip,
      };
      if (!shouldLogRequest(fields.path)) return null;
      if (isHealthCheck(fields.path)) logger.debug('request', fields);
      else logger.info('request', fields);
      return null;
    };

    res.on('finish', () => logRequest(false));
    res.on('close', () => logRequest(!res.writableEnded));
    next();
  });
};

export default requestContext;
