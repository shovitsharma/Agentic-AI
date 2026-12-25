// Pure validation/normalisation for the richer CA client profile and the
// engagement records that hold each service + financial year.
import { normalizeDocTypes, resolveRequiredDocs } from './caCore.js';

export const CA_ENTITY_TYPES = ['individual', 'proprietorship', 'partnership', 'llp', 'company', 'trust', 'society', 'huf', 'other'];
export const CA_ENGAGEMENT_STATUSES = ['active', 'on_hold', 'completed'];
export const CA_MAX_ADDRESSES = 3;
export const CA_MAX_CONTACTS = 5;

const PAN_PATTERN = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
const GSTIN_PATTERN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const FINANCIAL_YEAR_PATTERN = /^([0-9]{4})-([0-9]{2})$/;

export const text = (value, max = 120) => String(value ?? '').trim().slice(0, max);

export const currentFinancialYear = (date = new Date()) => {
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth() + 1;
  const start = month >= 4 ? year : year - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
};

export const normalizeFinancialYear = (value) => {
  const raw = text(value, 9);
  if (!raw) return '';
  const match = raw.match(FINANCIAL_YEAR_PATTERN);
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (end !== (start + 1) % 100) return null;
  return raw;
};

const normalizeAddresses = (rows) => {
  if (!Array.isArray(rows)) return [];
  return rows.slice(0, CA_MAX_ADDRESSES).map((row) => ({
    label: text(row?.label, 40),
    line1: text(row?.line1, 160),
    line2: text(row?.line2, 160),
    city: text(row?.city, 80),
    state: text(row?.state, 80),
    pincode: text(row?.pincode, 12),
  })).filter((row) => row.line1 || row.city || row.pincode);
};

const normalizeContacts = (rows) => {
  if (!Array.isArray(rows)) return [];
  return rows.slice(0, CA_MAX_CONTACTS).map((row) => ({
    name: text(row?.name, 80),
    phone: text(row?.phone, 20),
    email: text(row?.email, 160).toLowerCase(),
    role: text(row?.role, 60),
  })).filter((row) => row.name || row.phone || row.email);
};

/**
 * Validate a profile patch. Omitted keys keep their stored value; arrays are
 * replaced when supplied. Returns `{ ok, profile }` or `{ ok: false, error }`.
 */
export const normalizeCaProfile = (input, existing = {}) => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'Profile must be an object.' };
  }
  const profile = {
    pan: text(existing.pan, 10),
    gstin: text(existing.gstin, 15),
    cin: text(existing.cin, 21).toUpperCase(),
    entityType: text(existing.entityType, 20),
    financialYear: text(existing.financialYear, 9),
    keySignatory: {
      name: text(existing.keySignatory?.name, 80),
      role: text(existing.keySignatory?.role, 60),
    },
    addresses: Array.isArray(existing.addresses) ? existing.addresses : [],
    contacts: Array.isArray(existing.contacts) ? existing.contacts : [],
  };

  if (input.pan !== undefined) {
    const pan = text(input.pan, 10).toUpperCase();
    if (pan && !PAN_PATTERN.test(pan)) return { ok: false, error: 'PAN must be in the form ABCDE1234F.' };
    profile.pan = pan;
  }
  if (input.gstin !== undefined) {
    const gstin = text(input.gstin, 15).toUpperCase();
    if (gstin && !GSTIN_PATTERN.test(gstin)) return { ok: false, error: 'GSTIN must be a valid 15-character GST number.' };
    profile.gstin = gstin;
  }
  if (input.cin !== undefined) profile.cin = text(input.cin, 21).toUpperCase();
  if (input.keySignatory !== undefined) {
    if (!input.keySignatory || typeof input.keySignatory !== 'object' || Array.isArray(input.keySignatory)) {
      return { ok: false, error: 'Key signatory must include a name and role.' };
    }
    profile.keySignatory = {
      name: text(input.keySignatory.name, 80),
      role: text(input.keySignatory.role, 60),
    };
  }
  if (input.entityType !== undefined) {
    const entityType = text(input.entityType, 20).toLowerCase();
    if (entityType && !CA_ENTITY_TYPES.includes(entityType)) return { ok: false, error: 'Choose a valid entity type.' };
    profile.entityType = entityType;
  }
  if (input.financialYear !== undefined) {
    const financialYear = normalizeFinancialYear(input.financialYear);
    if (financialYear === null) return { ok: false, error: 'Financial year must look like 2026-27.' };
    profile.financialYear = financialYear;
  }
  if (input.addresses !== undefined) {
    if (!Array.isArray(input.addresses)) return { ok: false, error: 'Addresses must be a list.' };
    profile.addresses = normalizeAddresses(input.addresses);
  }
  if (input.contacts !== undefined) {
    if (!Array.isArray(input.contacts)) return { ok: false, error: 'Contacts must be a list.' };
    profile.contacts = normalizeContacts(input.contacts);
  }

  return { ok: true, profile };
};

export const normalizeSelectedServices = (input, serviceTypes = []) => {
  if (!Array.isArray(input)) return { ok: false, error: 'Services must be a list.' };
  if (input.length > 30) return { ok: false, error: 'Choose no more than 30 services.' };
  const configured = new Map((serviceTypes || []).map((item) => [text(item?.name, 80).toLowerCase(), text(item?.name, 80)]));
  const hasOther = configured.has('other');
  const seenLower = new Set();
  const requested = [];
  for (const item of (Array.isArray(input) ? input : [])) {
    const t = text(item, 80);
    const l = t.toLowerCase();
    if (t && !seenLower.has(l)) {
      seenLower.add(l);
      requested.push(t);
    }
  }
  const unknown = [];
  const valid = [];
  for (const raw of requested) {
    const lower = raw.toLowerCase();
    if (configured.has(lower)) {
      valid.push(configured.get(lower));
    } else if (hasOther && (lower.startsWith('other:') || lower.startsWith('other - ') || lower.startsWith('other '))) {
      valid.push(raw);
    } else {
      unknown.push(raw);
    }
  }
  if (unknown.length) return { ok: false, error: `Unknown service: ${unknown.join(', ')}.` };
  return { ok: true, services: valid };
};

/**
 * Validate an engagement create/update payload.
 */
export const normalizeEngagementInput = (input = {}, { serviceTypes = [], docTypes = [] } = {}) => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'Engagement must be an object.' };
  }
  const service = text(input.service, 80);
  if (!service) return { ok: false, error: 'Choose a service for this engagement.' };

  const financialYear = input.financialYear === undefined
    ? currentFinancialYear()
    : normalizeFinancialYear(input.financialYear);
  if (financialYear === null) return { ok: false, error: 'Financial year must look like 2026-27.' };

  const status = input.status === undefined ? 'active' : text(input.status, 20).toLowerCase();
  if (!CA_ENGAGEMENT_STATUSES.includes(status)) return { ok: false, error: 'Choose a valid engagement status.' };

  const requiredDocs = input.requiredDocs === undefined
    ? resolveRequiredDocs(service, serviceTypes)
    : normalizeDocTypes(input.requiredDocs, docTypes);

  let tenureMonths;
  if (input.tenureMonths !== undefined) {
    if (input.tenureMonths === null || input.tenureMonths === '') {
      tenureMonths = null;
    } else {
      const raw = Number(input.tenureMonths);
      if (!Number.isInteger(raw) || raw < 1 || raw > 60) {
        return { ok: false, error: 'Service tenure must be between 1 and 60 months.' };
      }
      tenureMonths = raw;
    }
  }

  let pricePaise;
  if (input.pricePaise !== undefined) {
    if (input.pricePaise === null || input.pricePaise === '') {
      pricePaise = null;
    } else {
      const raw = Number(input.pricePaise);
      if (!Number.isFinite(raw) || raw < 0 || raw > 100_000_000) {
        return { ok: false, error: 'Price must be a valid amount.' };
      }
      pricePaise = Math.round(raw);
    }
  } else {
    const defaultService = serviceTypes.find(
      (item) => item.name?.trim().toLowerCase() === service.trim().toLowerCase()
    );
    pricePaise = defaultService?.pricePaise ?? null;
  }

  return {
    ok: true,
    engagement: {
      service,
      financialYear,
      status,
      requiredDocs,
      notes: text(input.notes, 1000),
      ...(tenureMonths !== undefined ? { tenureMonths } : {}),
      ...(pricePaise !== undefined ? { pricePaise } : {}),
    },
  };
};
