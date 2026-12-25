import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getAppEnv,
  getFrontendOrigins,
  isDeployedEnv,
  isOriginAllowed,
  legacyRoutesEnabled,
  validateEnv,
} from '../config/env.js';
import { getCookieOptions } from '../config/constants.js';
import { requestContext } from '../middleware/observability.js';
import { serializeCaClient } from '../services/caCore.js';
import { currentFinancialYear, normalizeCaProfile, normalizeEngagementInput } from '../services/caProfile.js';
import { notifyCa } from '../services/caNotify.js';
import {
  buildChecklist,
  ensureChecklist,
  pendingDocTypes,
  requiredDocsFromChecklist,
  serializeChecklist,
} from '../services/caChecklist.js';
import { dueBucket, normalizeTaskInput } from '../services/caTasks.js';
import { followUpBucket, normalizeLeadInput, normalizePublicEnquiryInput } from '../services/caLeads.js';
import {
  CA_DOC_URL_TTL_SECONDS,
  MAX_CA_DOC_BYTES,
  buildCaDocPublicId,
  isStorageConfigured,
  validateCaUpload,
} from '../services/caStorage.js';

const withEnv = (patch, run) => {
  const saved = {};
  for (const key of Object.keys(patch)) {
    saved[key] = process.env[key];
    if (patch[key] === undefined) delete process.env[key];
    else process.env[key] = patch[key];
  }
  try {
    return run();
  } finally {
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
};

const completeProductionEnv = () => ({
  APP_ENV: 'production',
  MONGODB_URI: 'mongodb://127.0.0.1:27017/ca_test',
  ACCESS_TOKEN_KEY: 'a'.repeat(48),
  REFRESH_TOKEN_KEY: 'b'.repeat(48),
  FRONTEND_URL: 'https://crm.ca-platform.test',
  REDIS_HOST: '127.0.0.1',
});

test('environment names are normalized and aliases resolve', () => {
  assert.equal(getAppEnv({ NODE_ENV: 'prod' }), 'production');
  assert.equal(getAppEnv({ APP_ENV: 'stage' }), 'staging');
  assert.equal(getAppEnv({ NODE_ENV: 'test' }), 'test');
  assert.equal(getAppEnv({}), 'development');
  assert.equal(isDeployedEnv({ APP_ENV: 'staging' }), true);
  assert.equal(isDeployedEnv({ APP_ENV: 'development' }), false);
});

test('production configuration fails fast when required secrets are missing', () => {
  const report = validateEnv({ APP_ENV: 'production', MONGODB_URI: '' });
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((line) => line.includes('MONGODB_URI')));
  assert.ok(report.errors.some((line) => line.includes('ACCESS_TOKEN_KEY')));
});

test('production configuration rejects placeholder and short secrets', () => {
  const report = validateEnv({
    ...completeProductionEnv(),
    ACCESS_TOKEN_KEY: 'your_access_token_key',
    REFRESH_TOKEN_KEY: 'short',
  });
  assert.equal(report.ok, false);
  assert.ok(report.errors.some((line) => line.includes('ACCESS_TOKEN_KEY') && line.includes('placeholder')));
  assert.ok(report.errors.some((line) => line.includes('REFRESH_TOKEN_KEY') && line.includes('at least 32')));
});

test('a complete production configuration passes validation', () => {
  const report = validateEnv(completeProductionEnv());
  assert.equal(report.ok, true);
  assert.deepEqual(report.errors, []);
  assert.equal(report.appEnv, 'production');
});

test('development reports missing configuration as warnings, not errors', () => {
  const report = validateEnv({ APP_ENV: 'development' });
  assert.equal(report.ok, true);
  assert.ok(report.warnings.length > 0);
});

test('bulk and optional legacy modules stay disabled unless explicitly enabled', () => {
  assert.equal(legacyRoutesEnabled({}), false);
  assert.equal(legacyRoutesEnabled({ LEGACY_ROUTES_ENABLED: 'false' }), false);
  assert.equal(legacyRoutesEnabled({ LEGACY_ROUTES_ENABLED: 'true' }), true);
});

test('cookie options differ between development and production', () => {
  withEnv({ APP_ENV: 'development', COOKIE_SECURE: undefined, COOKIE_SAMESITE: undefined, PROD_DOMAIN: undefined }, () => {
    const dev = getCookieOptions();
    assert.equal(dev.secure, false);
    assert.equal(dev.sameSite, 'Lax');
    assert.equal(dev.httpOnly, true);
  });

  withEnv({ APP_ENV: 'production', COOKIE_SECURE: undefined, COOKIE_SAMESITE: undefined, PROD_DOMAIN: 'ca-platform.test' }, () => {
    const prod = getCookieOptions();
    assert.equal(prod.secure, true);
    assert.equal(prod.sameSite, 'None');
    assert.equal(prod.domain, 'ca-platform.test');
  });

  withEnv({ APP_ENV: 'staging', COOKIE_SECURE: 'false', COOKIE_SAMESITE: undefined, PROD_DOMAIN: undefined }, () => {
    const staging = getCookieOptions();
    assert.equal(staging.secure, false);
    assert.equal(staging.sameSite, 'Lax');
  });
});

test('shared origins come from FRONTEND_URL, with local defaults only in development', () => {
  assert.deepEqual(getFrontendOrigins({ APP_ENV: 'production', FRONTEND_URL: 'https://a.test/, https://b.test' }), ['https://a.test', 'https://b.test']);
  assert.deepEqual(getFrontendOrigins({ APP_ENV: 'development' }), ['http://localhost:3000', 'http://localhost:3001']);
  assert.deepEqual(
    getFrontendOrigins({ APP_ENV: 'development', FRONTEND_URL: 'http://localhost:3000' }),
    ['http://localhost:3000', 'http://localhost:3001'],
  );
  assert.deepEqual(getFrontendOrigins({ APP_ENV: 'production' }), []);

  const env = { APP_ENV: 'production', FRONTEND_URL: 'https://app.test' };
  assert.equal(isOriginAllowed('https://app.test', env), true);
  assert.equal(isOriginAllowed('https://app.test/', env), true);
  assert.equal(isOriginAllowed('https://evil.test', env), false);
  assert.equal(isOriginAllowed(undefined, env), true);
});

test('document uploads allow only safe document types and sizes', () => {
  const pdf = validateCaUpload({ originalname: 'PAN Card.pdf', mimetype: 'application/pdf', size: 1024 });
  assert.equal(pdf.ok, true);
  assert.equal(pdf.ext, 'pdf');
  assert.equal(pdf.resourceType, 'image');

  const sheet = validateCaUpload({ originalname: 'ledger.xlsx', mimetype: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', size: 2048 });
  assert.equal(sheet.ok, true);
  assert.equal(sheet.resourceType, 'raw');

  assert.equal(validateCaUpload({ originalname: 'setup.exe', mimetype: 'application/octet-stream', size: 10 }).ok, false);
  assert.equal(validateCaUpload({ originalname: 'photo.pdf', mimetype: 'image/png', size: 10 }).ok, false);
  assert.equal(validateCaUpload({ originalname: 'empty.pdf', mimetype: 'application/pdf', size: 0 }).ok, false);
  assert.equal(validateCaUpload({ originalname: 'big.pdf', mimetype: 'application/pdf', size: MAX_CA_DOC_BYTES + 1 }).ok, false);
  assert.equal(validateCaUpload({ originalname: 'no-extension', mimetype: 'application/pdf', size: 10 }).ok, false);
});

test('storage keys are workspace/client scoped and unguessable', () => {
  const key = buildCaDocPublicId({ ownerId: 'owner-1', clientId: 'client-9', now: new Date('2026-10-23T00:00:00Z') });
  assert.match(key, /^ca-docs\/owner-1\/client-9\/2026-10\/[0-9a-f-]{36}$/);
  assert.notEqual(key, buildCaDocPublicId({ ownerId: 'owner-1', clientId: 'client-9', now: new Date('2026-10-23T00:00:00Z') }));
  assert.equal(CA_DOC_URL_TTL_SECONDS, 300);
});

test('storage reports unconfigured without Cloudinary credentials', () => {
  withEnv({ CLOUD_NAME: undefined, CLOUD_API_KEY: undefined, CLOUD_API_SECRET: undefined }, () => {
    assert.equal(isStorageConfigured(), false);
  });
  withEnv({ CLOUD_NAME: 'demo', CLOUD_API_KEY: 'key', CLOUD_API_SECRET: 'secret' }, () => {
    assert.equal(isStorageConfigured(), true);
  });
});

test('serialized clients never expose storage keys', () => {
  const client = serializeCaClient({
    requiredDocs: ['PAN_CARD'],
    receivedDocs: [{
      docType: 'PAN_CARD',
      status: 'received',
      storage: { provider: 'cloudinary', publicId: 'ca-docs/o/c/secret', format: 'pdf', mimeType: 'application/pdf', bytes: 10 },
    }],
  });
  assert.equal(client.receivedDocs[0].storage.publicId, undefined);
  assert.equal(client.receivedDocs[0].storage.mimeType, 'application/pdf');
});

test('financial years follow the April–March cycle', () => {
  assert.equal(currentFinancialYear(new Date('2026-03-31T00:00:00Z')), '2025-26');
  assert.equal(currentFinancialYear(new Date('2026-04-01T00:00:00Z')), '2026-27');
  const profile = normalizeCaProfile({ financialYear: '2026-27' }, {});
  assert.equal(profile.ok, true);
  assert.equal(profile.profile.financialYear, '2026-27');
  assert.equal(normalizeCaProfile({ financialYear: '2026-28' }, {}).ok, false);
});

test('profile validation normalises PAN, GSTIN and entity type', () => {
  const result = normalizeCaProfile({
    pan: 'abcde1234f',
    gstin: '29abcde1234f1z5',
    entityType: 'Company',
    addresses: [{ line1: ' 1 MG Road ', city: 'Bengaluru' }],
    contacts: [{ name: ' Priya ', phone: '9876543210' }],
  }, {});
  assert.equal(result.ok, true);
  assert.equal(result.profile.pan, 'ABCDE1234F');
  assert.equal(result.profile.gstin, '29ABCDE1234F1Z5');
  assert.equal(result.profile.entityType, 'company');
  assert.equal(result.profile.addresses[0].city, 'Bengaluru');
  assert.equal(result.profile.contacts[0].name, 'Priya');

  assert.equal(normalizeCaProfile({ pan: 'BAD' }, {}).ok, false);
  assert.equal(normalizeCaProfile({ gstin: '123' }, {}).ok, false);
  assert.equal(normalizeCaProfile({ entityType: 'alien' }, {}).ok, false);
});

test('engagement input resolves the service checklist and defaults the year', () => {
  const serviceTypes = [{ name: 'GST Registration', requiredDocs: ['PAN_CARD', 'BANK_STATEMENT'] }];
  const result = normalizeEngagementInput({ service: 'GST Registration' }, { serviceTypes, docTypes: ['PAN_CARD', 'BANK_STATEMENT'] });
  assert.equal(result.ok, true);
  assert.deepEqual(result.engagement.requiredDocs, ['PAN_CARD', 'BANK_STATEMENT']);
  assert.equal(result.engagement.status, 'active');
  assert.match(result.engagement.financialYear, /^\d{4}-\d{2}$/);

  assert.equal(normalizeEngagementInput({ service: '' }, { serviceTypes }).ok, false);
  assert.equal(normalizeEngagementInput({ service: 'ITR', status: 'paused' }, { serviceTypes }).ok, false);
  assert.equal(normalizeEngagementInput({ service: 'GST Registration', tenureMonths: 6 }, { serviceTypes }).engagement.tenureMonths, 6);
  assert.equal(normalizeEngagementInput({ service: 'GST Registration', tenureMonths: '3' }, { serviceTypes }).engagement.tenureMonths, 3);
  assert.equal(normalizeEngagementInput({ service: 'GST Registration', tenureMonths: null }, { serviceTypes }).engagement.tenureMonths, null);
  assert.equal(normalizeEngagementInput({ service: 'GST Registration', tenureMonths: 0 }, { serviceTypes }).ok, false);
  assert.equal(normalizeEngagementInput({ service: 'GST Registration', tenureMonths: 61 }, { serviceTypes }).ok, false);

  // Price tests: custom price taken if provided, otherwise default price from serviceTypes
  assert.equal(normalizeEngagementInput({ service: 'GST Registration', pricePaise: 450000 }, { serviceTypes }).engagement.pricePaise, 450000);
  const catalogWithDefault = [{ name: 'GST Registration', requiredDocs: [], pricePaise: 300000 }];
  assert.equal(normalizeEngagementInput({ service: 'GST Registration' }, { serviceTypes: catalogWithDefault }).engagement.pricePaise, 300000);
  assert.equal(normalizeEngagementInput({ service: 'GST Registration', pricePaise: 500000 }, { serviceTypes: catalogWithDefault }).engagement.pricePaise, 500000);
  assert.equal(normalizeEngagementInput({ service: 'GST Registration', pricePaise: null }, { serviceTypes: catalogWithDefault }).engagement.pricePaise, null);
  assert.equal(normalizeEngagementInput({ service: 'GST Registration', pricePaise: -50 }, { serviceTypes }).ok, false);
  assert.equal(normalizeEngagementInput({ service: 'GST Registration', pricePaise: 100000001 }, { serviceTypes }).ok, false);
});

test('checklist keeps a single source of truth for pending documents', () => {
  const checklist = buildChecklist(['PAN_CARD', 'BANK_STATEMENT', 'PAN_CARD']);
  assert.equal(checklist.length, 2, 'duplicate requirements collapse to one row');

  checklist[0].status = 'requested';
  checklist[1].status = 'waived';
  assert.deepEqual(requiredDocsFromChecklist(checklist), ['PAN_CARD'], 'waived items drop out of the required list');

  const rows = serializeChecklist(checklist, [
    { docType: 'PAN_CARD', status: 'verified', version: 2, storage: { publicId: 'x' }, receivedAt: '2026-10-23T00:00:00Z' },
  ]);
  assert.equal(rows[0].status, 'verified', 'the stored file wins over the request state');
  assert.equal(rows[0].requestStatus, 'requested');
  assert.equal(rows[0].hasFile, true);
  assert.equal(rows[1].status, 'waived');
  assert.deepEqual(pendingDocTypes(checklist, []), ['PAN_CARD'], 'requested without a file stays pending');
  assert.deepEqual(pendingDocTypes(checklist, [{ docType: 'PAN_CARD', status: 'verified' }]), [], 'a verified document is no longer pending');
});

test('an engagement created before checklists existed gets one on demand', () => {
  const engagement = { requiredDocs: ['PAN_CARD', 'AADHAR_CARD'], docChecklist: [] };
  ensureChecklist(engagement, ['PAN_CARD']);
  assert.equal(engagement.docChecklist.length, 2, 'backfills from the stored requirements');
  const untouched = { requiredDocs: ['PAN_CARD'], docChecklist: buildChecklist(['PAN_CARD', 'OTHER']) };
  ensureChecklist(untouched, ['X']);
  assert.equal(untouched.docChecklist.length, 2, 'never rebuilds an existing checklist');
});

test('notifications never target the person who caused the event', async () => {
  const self = await notifyCa({ owner: 'owner', recipient: 'user-a', actor: 'user-a', type: 'document.upload', message: 'Uploaded PAN' });
  assert.equal(self.skipped, 'self');
  const missing = await notifyCa({ owner: 'owner', recipient: null, type: 'document.upload', message: 'Uploaded PAN' });
  assert.equal(missing.skipped, true);
});

test('request middleware keeps a valid request ID and replaces junk', () => {
  const makePair = () => {
    const headers = {};
    let finish = null;
    const req = {
      get: (name) => (name.toLowerCase() === 'x-request-id' ? incoming : undefined),
      method: 'GET',
      originalUrl: '/api/health?probe=1',
      path: '/api/health',
      ip: '127.0.0.1',
    };
    const res = {
      statusCode: 200,
      writableEnded: true,
      setHeader: (key, value) => { headers[key] = value; },
      on: (event, callback) => { if (event === 'finish') finish = callback; },
    };
    return { req, res, headers, done: () => finish?.() };
  };

  let incoming = 'abc12345-valid-id';
  const first = makePair();
  requestContext(first.req, first.res, () => {});
  assert.equal(first.headers['X-Request-Id'], 'abc12345-valid-id');
  assert.equal(first.req.id, 'abc12345-valid-id');
  first.done();

  incoming = 'bad id with spaces';
  const second = makePair();
  requestContext(second.req, second.res, () => {});
  assert.notEqual(second.headers['X-Request-Id'], 'bad id with spaces');
  assert.match(second.headers['X-Request-Id'], /^[0-9a-f-]{36}$/);
  second.done();
});

test('task input is validated and normalised before storage', () => {
  const parsed = normalizeTaskInput({
    title: '  Call client about GST filing  ',
    priority: 'HIGH',
    status: 'in_progress',
    dueAt: '2026-10-30T10:00:00.000Z',
    checklist: [{ text: ' Pull up the ledger ', done: true }, { text: 'Confirm GSTR-3B', done: false }],
  });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.task.title, 'Call client about GST filing');
  assert.equal(parsed.task.priority, 'high');
  assert.equal(parsed.task.status, 'in_progress');
  assert.equal(parsed.task.dueAt.toISOString(), '2026-10-30T10:00:00.000Z');
  assert.deepEqual(parsed.task.checklist[0], { text: 'Pull up the ledger', done: true });

  assert.equal(normalizeTaskInput({ title: '   ' }).ok, false, 'a blank title is rejected');
  assert.equal(normalizeTaskInput({ priority: 'urgent' }).ok, false, 'unknown priorities are rejected');
  assert.equal(normalizeTaskInput({ status: 'cancelled' }).ok, false, 'unknown statuses are rejected');
  assert.equal(normalizeTaskInput({ dueAt: 'tomorrow-ish' }).ok, false, 'garbage dates are rejected');
  assert.equal(normalizeTaskInput({ checklist: 'nope' }).ok, false, 'checklist must be a list');
  assert.equal(normalizeTaskInput({ checklist: [{ text: '' }] }).ok, false, 'empty checklist items are rejected');
  assert.equal(normalizeTaskInput('nope').ok, false, 'non-objects are rejected');

  const patch = normalizeTaskInput({ status: 'done' });
  assert.equal(patch.ok, true, 'partial updates only touch the provided fields');
  assert.deepEqual(Object.keys(patch.task), ['status']);
});

test('due buckets sort tasks into overdue, today, week and later', () => {
  const now = new Date('2026-10-23T09:00:00');
  assert.equal(dueBucket(new Date('2026-10-22T08:00:00'), now), 'overdue');
  assert.equal(dueBucket(new Date('2026-10-23T18:00:00'), now), 'today');
  assert.equal(dueBucket(new Date('2026-10-27T12:00:00'), now), 'week');
  assert.equal(dueBucket(new Date('2026-11-15T12:00:00'), now), 'later');
  assert.equal(dueBucket(null, now), 'none');
  assert.equal(dueBucket('not-a-date', now), 'none');
});

test('lead input validates contact details, source, status and follow-up time', () => {
  const parsed = normalizeLeadInput({
    name: '  Acme Traders  ',
    phone: '98765 43210',
    email: 'OWNER@ACME.TEST',
    business: ' Acme ',
    source: 'WEBSITE',
    requirement: ' GST registration ',
    status: 'contacted',
    followUpAt: '2026-11-01T10:00:00.000Z',
    notes: ' Call after lunch. ',
  });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.lead.name, 'Acme Traders');
  assert.equal(parsed.lead.phone, '+919876543210');
  assert.equal(parsed.lead.email, 'owner@acme.test');
  assert.equal(parsed.lead.source, 'website');
  assert.equal(parsed.lead.status, 'contacted');
  assert.equal(parsed.lead.followUpAt.toISOString(), '2026-11-01T10:00:00.000Z');

  assert.equal(normalizeLeadInput({}, { partial: false }).ok, false, 'create needs a name and phone');
  assert.equal(normalizeLeadInput({ name: 'A', phone: '123' }, { partial: false }).ok, false, 'phone must be dialable');
  assert.equal(normalizeLeadInput({ email: 'bad' }, { partial: true }).ok, false, 'email is validated on patch');
  assert.equal(normalizeLeadInput({ source: 'billboard' }, { partial: true }).ok, false, 'unknown sources are rejected');
  assert.equal(normalizeLeadInput({ status: 'converted' }, { partial: true }).ok, false, 'conversion has its own action');
  assert.equal(normalizeLeadInput({ followUpAt: 'not-a-date' }, { partial: true }).ok, false, 'follow-up must be a date');

  const patch = normalizeLeadInput({ status: 'qualified' }, { partial: true });
  assert.equal(patch.ok, true);
  assert.deepEqual(Object.keys(patch.lead), ['status']);
});

test('public enquiry requires consent, a requirement and passes the honeypot', () => {
  const base = { name: 'Public Lead', phone: '9876500002', requirement: 'Need help with GST', consent: true };
  const parsed = normalizePublicEnquiryInput({ ...base, source: 'referral', status: 'proposal' });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.lead.source, 'website', 'public enquiries always come from the website');
  assert.equal(parsed.lead.status, 'new', 'public enquiries always start as new');

  assert.equal(normalizePublicEnquiryInput({ ...base, consent: false }).ok, false, 'consent is required');
  assert.equal(normalizePublicEnquiryInput({ ...base, requirement: '' }).ok, false, 'requirement is required');
  const spam = normalizePublicEnquiryInput({ ...base, companyWebsite: 'https://bot.example' });
  assert.equal(spam.spam, true, 'honeypot submissions are ignored');
});

test('lead follow-up buckets split overdue, today, week and later', () => {
  const now = new Date('2026-10-28T09:00:00');
  assert.equal(followUpBucket(new Date('2026-10-27T18:00:00'), now), 'overdue');
  assert.equal(followUpBucket(new Date('2026-10-28T15:00:00'), now), 'today');
  assert.equal(followUpBucket(new Date('2026-11-02T12:00:00'), now), 'week');
  assert.equal(followUpBucket(new Date('2026-11-20T12:00:00'), now), 'later');
  assert.equal(followUpBucket(null, now), 'none');
});
