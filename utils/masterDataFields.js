const RESERVED_KEYS = new Set([
  '_id', '__v', 'phoneRaw', 'searchText', 'sheetId', 'workspaceId',
  'createdAt', 'updatedAt', 'source', 'importJobId', 'data', 'constructor', 'prototype'
]);

const DEFAULT_FIELDS = [
  { key: 'phone', label: 'Phone', type: 'phone', required: true, system: true },
  { key: 'name', label: 'Name', type: 'text', required: false, system: true },
  { key: 'email', label: 'Email', type: 'text', required: false, system: true }
];

export const fieldLabelKey = (value) => String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

export const dedupeFieldsByLabel = (fields = []) => {
  const seen = new Map();
  const out = [];
  for (const field of fields) {
    const labelKey = fieldLabelKey(field.label);
    const existing = seen.get(labelKey);
    if (!existing) {
      seen.set(labelKey, field);
      out.push(field);
      continue;
    }
    if (!existing.system && field.system) {
      out[out.indexOf(existing)] = field;
      seen.set(labelKey, field);
    }
  }
  return out;
};

export const sanitizeKey = (value, fallback = 'detail') => {
  let key = String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!key) key = fallback;
  if (/^[0-9]/.test(key)) key = `d_${key}`;
  if (RESERVED_KEYS.has(key) || key.startsWith('$')) key = `detail_${key}`;
  return key.slice(0, 60);
};

export const normalizeFields = (input, { defaults = true } = {}) => {
  const source = Array.isArray(input) && input.length
    ? input
    : defaults
      ? DEFAULT_FIELDS
      : [];

  const used = new Set();
  const fields = source.map((raw, index) => {
    const label = String(raw?.label ?? raw?.name ?? raw?.key ?? `Detail ${index + 1}`).trim().slice(0, 80);
    let key = raw?.key ? sanitizeKey(raw.key) : sanitizeKey(label || `detail_${index + 1}`);
    let suffix = 2;
    const base = key;
    while (used.has(key)) key = `${base}_${suffix++}`;
    used.add(key);

    return {
      key,
      label: label || key,
      type: key === 'phone' ? 'phone' : 'text',
      required: Boolean(raw?.required),
      options: [],
      indexed: Boolean(raw?.indexed),
      visible: true,
      order: index,
      system: Boolean(raw?.system) || ['phone', 'name', 'email'].includes(key)
    };
  });

  let phone = fields.find((field) => field.key === 'phone');
  if (!phone) {
    phone = { ...DEFAULT_FIELDS[0], order: 0, options: [], indexed: true, visible: true };
    fields.unshift(phone);
  }
  phone.type = 'phone';
  phone.required = true;
  phone.system = true;
  phone.visible = true;

  for (const field of fields) {
    if (field.key === 'name' || field.key === 'email') field.system = true;
    if (field.key !== 'phone') {
      field.type = 'text';
      field.options = [];
    }
    field.visible = true;
  }

  return dedupeFieldsByLabel(fields).map((field, index) => ({ ...field, order: index }));
};

export const fieldMap = (fields = []) => {
  const map = new Map();
  for (const field of fields) map.set(field.key, field);
  return map;
};

const isEmpty = (value) => value === null || value === undefined || String(value).trim() === '';

export const coerceValue = (field, raw) => {
  if (isEmpty(raw)) {
    if (field.required) return { ok: false, message: `${field.label} is required.` };
    return { ok: true, value: undefined };
  }

  const text = typeof raw === 'string' ? raw.trim() : raw;

  switch (field.type) {
    case 'number': {
      const cleaned = typeof text === 'string' ? text.replace(/,/g, '').trim() : text;
      const value = Number(cleaned);
      if (!Number.isFinite(value)) return { ok: false, message: `${field.label} must be a number.` };
      return { ok: true, value };
    }
    case 'email': {
      const value = String(text).trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
        return { ok: false, message: `${field.label} is not a valid email address.` };
      }
      return { ok: true, value };
    }
    case 'date': {
      const parsed = raw instanceof Date ? raw : new Date(String(text));
      if (Number.isNaN(parsed.getTime())) return { ok: false, message: `${field.label} is not a valid date.` };
      return { ok: true, value: parsed.toISOString().slice(0, 10) };
    }
    case 'boolean': {
      const normalized = String(text).trim().toLowerCase();
      if (['true', 'yes', '1'].includes(normalized)) return { ok: true, value: true };
      if (['false', 'no', '0'].includes(normalized)) return { ok: true, value: false };
      return { ok: false, message: `${field.label} must be Yes or No.` };
    }
    case 'select': {
      const value = String(text).trim();
      if (field.options?.length && !field.options.includes(value)) {
        return { ok: false, message: `${field.label} must be one of: ${field.options.join(', ')}.` };
      }
      return { ok: true, value };
    }
    default:
      return { ok: true, value: String(text).slice(0, 2000) };
  }
};

export const buildSearchText = (phone, data = {}) =>
  [phone, ...Object.values(data || {})]
    .filter((value) => value !== null && value !== undefined && value !== '')
    .join(' ')
    .toLowerCase()
    .slice(0, 4000);

export const escapeCsvCell = (value) => {
  if (value === null || value === undefined) return '';
  let text = String(value);
  // Spreadsheet formula injection guard. Keep normal E.164 phone numbers intact.
  const phoneLike = /^\+\d{10,15}$/.test(text);
  const numberLike = /^-?\d+(\.\d+)?$/.test(text);
  if (!phoneLike && !numberLike && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  if (/[",\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
};

export const toCsvLine = (values) => values.map(escapeCsvCell).join(',');
