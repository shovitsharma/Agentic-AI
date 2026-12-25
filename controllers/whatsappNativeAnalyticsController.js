import ErrorWrapper from '../errors/ErrorWrapper.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import WhatsAppConnection from '../models/WhatsAppConnection.js';
import { decryptSecret } from '../utils/vaultCrypto.js';

const allowedFields = new Set(['analytics', 'conversation_analytics', 'pricing_analytics', 'template_analytics', 'template_group_analytics', 'group_analytics']);
const listFields = new Set(['phone_numbers', 'country_codes', 'product_types', 'metric_types', 'conversation_categories', 'conversation_types', 'conversation_directions', 'dimensions', 'pricing_types', 'pricing_categories', 'template_ids', 'template_group_ids', 'group_ids', 'directions']);
const queryFields = new Set(['start', 'end', 'granularity', 'phone_numbers', 'country_codes', 'product_types', 'metric_types', 'conversation_categories', 'conversation_types', 'conversation_directions', 'dimensions', 'pricing_types', 'pricing_categories', 'template_ids', 'template_group_ids', 'group_ids', 'directions', 'product_type', 'use_waba_timezone']);
const workspace = (req) => req.workspaceId || req.user._id;

const normalizeValue = (key, value) => {
  if (listFields.has(key)) {
    const values = Array.isArray(value) ? value : String(value).split(',');
    if (!values.length || values.length > 100) throw new ErrorHandler(400, `${key} contains too many values`);
    if (values.some((item) => !/^[A-Za-z0-9_.:-]{1,100}$/.test(String(item).trim()))) throw new ErrorHandler(400, `${key} contains an invalid value`);
    return `[${values.map((item) => `"${String(item).trim()}"`).join(',')}]`;
  }
  return String(value).trim().slice(0, 80);
};

export const getNativeAnalytics = ErrorWrapper(async (req, res) => {
  const field = String(req.params.field || '').trim();
  if (!allowedFields.has(field)) throw new ErrorHandler(404, 'Analytics field is not supported');
  const connection = await WhatsAppConnection.findOne({ workspaceId: workspace(req), status: 'connected' }).select('+accessToken').lean();
  if (!connection) throw new ErrorHandler(409, 'Connect a WhatsApp Business account first');
  const now = Math.floor(Date.now() / 1000);
  const start = req.query.start || req.query.startDate || now - 30 * 86400;
  const end = req.query.end || req.query.endDate || now;
  const startValue = String(start).match(/^\d+$/) ? String(start) : String(Math.floor(new Date(String(start)).getTime() / 1000));
  const endValue = String(end).match(/^\d+$/) ? String(end) : String(Math.floor(new Date(String(end)).getTime() / 1000));
  if (!/^\d+$/.test(startValue) || !/^\d+$/.test(endValue) || Number(startValue) > Number(endValue)) throw new ErrorHandler(400, 'Analytics date range is invalid');
  const filters = [`start(${startValue})`, `end(${endValue})`];
  if (!req.query.granularity && field.includes('analytics')) filters.push('granularity(DAILY)');
  for (const key of queryFields) if (req.query[key] !== undefined && !['start', 'end', 'startDate', 'endDate', 'granularity'].includes(key)) filters.push(`${key}(${normalizeValue(key, req.query[key])})`);
  if (req.query.granularity !== undefined && !/^[A-Z_]{2,20}$/.test(String(req.query.granularity))) throw new ErrorHandler(400, 'Granularity is invalid');
  if (req.query.granularity !== undefined) filters.push(`granularity(${String(req.query.granularity)})`);
  const url = new URL(`https://graph.facebook.com/v24.0/${connection.wabaId}`);
  url.searchParams.set('fields', `${field}.${filters.join('.')}`);
  const response = await fetch(url, { signal: AbortSignal.timeout(15000), headers: { Authorization: `Bearer ${decryptSecret(connection.accessToken)}` } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.error) throw new ErrorHandler(502, data.error?.message || 'Meta analytics request failed');
  res.json({ success: true, data });
});

export const getTemplateGroupAnalytics = (req, res, next) => { req.params.field = 'template_group_analytics'; return getNativeAnalytics(req, res, next); };
export const getGroupAnalytics = (req, res, next) => { req.params.field = 'group_analytics'; return getNativeAnalytics(req, res, next); };
