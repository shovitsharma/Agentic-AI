// Pure rules for the CA workspace: stages, document checklists and reminder
// eligibility. No I/O so these can be unit tested without MongoDB.

export const CA_DOC_TYPES = [
  'PAN_CARD',
  'AADHAR_CARD',
  'GST_CERTIFICATE',
  'BANK_STATEMENT',
  'ITR_V',
  'FORM_16',
  'ELECTRICITY_BILL',
  'RENT_AGREEMENT',
  'OTHER',
];

export const CA_REMINDER_CHANNELS = ['whatsapp', 'voice', 'both'];

export const CA_DOC_LABELS = {
  PAN_CARD: 'PAN Card',
  AADHAR_CARD: 'Aadhaar Card',
  GST_CERTIFICATE: 'GST Certificate',
  BANK_STATEMENT: 'Bank Statement',
  ITR_V: 'ITR-V',
  FORM_16: 'Form 16',
  ELECTRICITY_BILL: 'Electricity Bill',
  RENT_AGREEMENT: 'Rent Agreement',
  OTHER: 'Other Document',
};

export const docLabel = (value, customDocTypes = []) => {
  const raw = String(value || '');
  const builtin = CA_DOC_LABELS[raw.toUpperCase()];
  if (builtin) return builtin;
  const match = (Array.isArray(customDocTypes) ? customDocTypes : [])
    .find((doc) => String(doc?.key || '').toUpperCase() === raw.toUpperCase());
  return match?.label || raw;
};

export const CUSTOM_DOC_PREFIX = 'CUSTOM_';

export const docKeyFromLabel = (label) =>
  `${CUSTOM_DOC_PREFIX}${text(label, 40).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'DOCUMENT'}`;

// Custom document types use a stable key (stored on clients) and a label the
// workspace can rename without breaking existing client checklists.
export const normalizeCustomDocTypes = (input, existing = []) => {
  if (!Array.isArray(input)) return [];
  const old = new Map(
    (Array.isArray(existing) ? existing : []).map((doc) => [String(doc?.key || '').toUpperCase(), doc]),
  );
  const reserved = new Set([...CA_DOC_TYPES, ...Object.values(CA_DOC_LABELS).map((label) => label.toUpperCase())]);
  const seenLabels = new Set();
  const seenKeys = new Set();
  const rows = [];
  input.slice(0, 30).forEach((item) => {
    const label = text(typeof item === 'string' ? item : item?.label, 60);
    if (!label) return;
    const upper = label.toUpperCase();
    if (reserved.has(upper) || seenLabels.has(upper)) return;
    seenLabels.add(upper);
    let key = text(typeof item === 'object' ? item?.key : old.get(upper)?.key, 50).toUpperCase();
    if (/^CUSTOM_[A-Z0-9_]+$/.test(key)) {
      if (seenKeys.has(key)) return;
    } else {
      const base = docKeyFromLabel(label);
      key = base;
      let suffix = 2;
      while (seenKeys.has(key)) key = `${base}_${suffix++}`;
    }
    seenKeys.add(key);
    rows.push({ key, label });
  });
  return rows;
};

export const allowedDocTypes = (customDocTypes = []) => [
  ...CA_DOC_TYPES,
  ...(Array.isArray(customDocTypes) ? customDocTypes : []).map((doc) => doc?.key).filter(Boolean),
];

export const storedDocTypes = (input) =>
  Array.isArray(input) ? unique(input.map((value) => text(value, 60)).filter(Boolean)) : [];

export const CA_DEFAULT_STAGES = [
  { key: 'enquiry', label: 'Enquiry', order: 0, color: 'slate' },
  { key: 'called', label: 'Called', order: 1, color: 'amber' },
  { key: 'onboarded', label: 'Onboarded', order: 2, color: 'emerald' },
];

export const CA_DEFAULT_SERVICE_TYPES = [
  {
    name: 'GST Registration',
    requiredDocs: ['PAN_CARD', 'AADHAR_CARD', 'ELECTRICITY_BILL', 'RENT_AGREEMENT', 'BANK_STATEMENT'],
    taskSteps: [
      'Collect KYC and business documents from the client',
      'Verify address proof and business details',
      'Submit the GST registration application',
      'Respond to portal queries or clarification notices',
      'Download the GST certificate and share it with the client',
    ],
  },
  {
    name: 'GST Return',
    requiredDocs: ['GST_CERTIFICATE', 'BANK_STATEMENT'],
    taskSteps: [
      'Collect and verify sales & purchase records / invoices from client',
      'Reconcile tax input credits and deductions',
      'Calculate tax liability or refund amount',
      'Share draft computation with client for approval',
      'File return on official portal and download filing receipt / acknowledgement',
    ],
  },
  {
    name: 'ITR Filing',
    requiredDocs: ['PAN_CARD', 'AADHAR_CARD', 'FORM_16', 'BANK_STATEMENT'],
    taskSteps: [
      'Collect income, deduction and investment documents from the client',
      'Reconcile income with Form 26AS and AIS',
      'Compute taxable income and tax liability',
      'Share the draft computation with the client for approval',
      'File the return and download the acknowledgement / ITR-V',
    ],
  },
  {
    name: 'Company Incorporation',
    requiredDocs: ['PAN_CARD', 'AADHAR_CARD', 'ELECTRICITY_BILL', 'RENT_AGREEMENT'],
    taskSteps: [
      'Reserve the company name and check availability',
      'Collect KYC and registered office documents',
      'Obtain DSC and DIN for the directors',
      'File the incorporation application (SPICe+)',
      'Download the certificate of incorporation and share it with the client',
    ],
  },
  { name: 'Other', requiredDocs: ['PAN_CARD', 'AADHAR_CARD'], taskSteps: [] },
];

export const CA_DEFAULT_TEMPLATES = {
  docReminder: { name: '', language: 'en' },
  docConfirmation: { name: '', language: 'en' },
  activityUpdate: { name: '', language: 'en' },
  payment: { name: '', language: 'en' },
  deadlineAlert: { name: '', language: 'en' },
};

const text = (value, max) => String(value ?? '').trim().slice(0, max);
const unique = (list) => Array.from(new Set(list));

export const slugifyStage = (label) => text(label, 40).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'stage';

export const normalizeStages = (input) => {
  const source = Array.isArray(input) && input.length ? input : CA_DEFAULT_STAGES;
  const seen = new Set();
  const stages = [];
  source.slice(0, 30).forEach((stage, index) => {
    const label = text(stage?.label, 40);
    if (!label) return;
    const base = slugifyStage(stage?.key || label);
    let key = base;
    let suffix = 2;
    while (seen.has(key)) key = `${base}_${suffix++}`;
    seen.add(key);
    stages.push({
      key,
      label,
      order: Number.isFinite(Number(stage?.order)) ? Number(stage.order) : index,
      color: text(stage?.color, 20) || 'slate',
    });
  });
  if (!stages.length) return CA_DEFAULT_STAGES.map((stage) => ({ ...stage }));
  return stages.sort((a, b) => a.order - b.order).map((stage, index) => ({ ...stage, order: index }));
};

export const normalizeDocTypes = (input, allowed = CA_DOC_TYPES) => {
  if (!Array.isArray(input)) return [];
  const pool = Array.isArray(allowed) && allowed.length ? allowed : CA_DOC_TYPES;
  const byUpper = new Map(pool.map((value) => [String(value).toUpperCase(), value]));
  return unique(input.map((value) => byUpper.get(text(value, 60).toUpperCase())).filter(Boolean));
};

export const normalizeServiceTypes = (input, allowed = CA_DOC_TYPES) => {
  const source = Array.isArray(input) && input.length ? input : CA_DEFAULT_SERVICE_TYPES;
  const seen = new Set();
  const rows = [];
  source.slice(0, 30).forEach((item) => {
    const name = text(item?.name, 80);
    if (!name) return;
    const key = name.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    const pricePaise = item?.pricePaise != null ? Math.round(Number(item.pricePaise)) : null;
    const billingType = ['one_time', 'recurring'].includes(item?.billingType) ? item.billingType : 'one_time';
    const fallbackSteps = CA_DEFAULT_SERVICE_TYPES.find((row) => row.name.toLowerCase() === key)?.taskSteps || [];
    const taskSteps = normalizeTaskSteps(item?.taskSteps !== undefined ? item.taskSteps : fallbackSteps);
    rows.push({ name, requiredDocs: normalizeDocTypes(item?.requiredDocs, allowed), pricePaise: Number.isFinite(pricePaise) && pricePaise >= 0 ? pricePaise : null, billingType, taskSteps });
  });
  return rows.length ? rows : CA_DEFAULT_SERVICE_TYPES.map((item) => ({ ...item, requiredDocs: [...item.requiredDocs], pricePaise: null, billingType: 'one_time', taskSteps: [...(item.taskSteps || [])] }));
};

export const normalizeTaskSteps = (input) => {
  if (!Array.isArray(input)) return [];
  return input
    .map((value) => text(value, 160))
    .filter(Boolean)
    .slice(0, 20);
};

// Resolve the checklist a new task should start with for a given service.
// An explicitly stored empty list means the firm chose no steps, so it wins
// over the built-in default; only a missing field falls back.
export const resolveTaskSteps = (serviceName, serviceTypes = []) => {
  const name = text(serviceName, 80).toLowerCase();
  if (!name) return [];
  const match = (serviceTypes || []).find((item) => text(item?.name, 80).toLowerCase() === name);
  if (match && match.taskSteps !== undefined) return normalizeTaskSteps(match.taskSteps);
  const fallback = CA_DEFAULT_SERVICE_TYPES.find((item) => item.name.toLowerCase() === name);
  return normalizeTaskSteps(fallback?.taskSteps || []);
};

export const resolveRequiredDocs = (serviceType, serviceTypes) => {
  const name = text(serviceType, 80).toLowerCase();
  if (!name) return [];
  const match = (serviceTypes || []).find((item) => text(item?.name, 80).toLowerCase() === name);
  if (match) return storedDocTypes(match.requiredDocs);
  if (name.startsWith('other:') || name.startsWith('other - ') || name.startsWith('other ')) {
    const otherMatch = (serviceTypes || []).find((item) => text(item?.name, 80).toLowerCase() === 'other');
    if (otherMatch) return storedDocTypes(otherMatch.requiredDocs);
  }
  return [];
};

export const missingDocs = (client) => {
  const required = storedDocTypes(client?.requiredDocs);
  const received = new Set(
    (Array.isArray(client?.receivedDocs) ? client.receivedDocs : [])
      .filter((doc) => ['received', 'verified'].includes(String(doc?.status || 'received')))
      .map((doc) => String(doc.docType || '').toUpperCase()),
  );
  return required.filter((doc) => !received.has(String(doc).toUpperCase()));
};

export const isReminderDue = (client, now = Date.now()) => {
  if (!client?.reminderConfig?.active) return false;
  if (!missingDocs(client).length) return false;
  const last = client.reminderConfig.lastRemindedAt ? new Date(client.reminderConfig.lastRemindedAt).getTime() : 0;
  const hours = Number(client.reminderConfig.frequencyHours || 24);
  return !last || now - last >= hours * 3600_000;
};

// Bull dedupes jobs by id. One slot per 15-minute scan keeps duplicate scans
// from sending the same reminder twice, while a later slot can retry after a
// failed send.
export const CA_REMINDER_SLOT_MS = 15 * 60_000;
export const reminderJobId = (clientId, now = Date.now()) =>
  `ca-reminder:${String(clientId)}:${Math.floor(Number(now) / CA_REMINDER_SLOT_MS)}`;

// Local clock in the workspace timezone, used to keep reminders inside
// business hours. Returns null when the timezone is unusable.
export const localClock = (timezone, now = new Date()) => {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: timezone || 'UTC', hour: '2-digit', minute: '2-digit', hour12: false }).format(now);
    const [hours, minutes] = parts.split(':').map(Number);
    return hours * 60 + minutes;
  } catch {
    return null;
  }
};

const toMinutes = (value) => {
  const [h, m] = String(value || '').split(':').map(Number);
  return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null;
};

export const isWithinBusinessHours = ({ timezone, businessStart, businessEnd }, now = new Date()) => {
  const clock = localClock(timezone, now);
  const start = toMinutes(businessStart || '09:00');
  const end = toMinutes(businessEnd || '19:00');
  if (clock === null || start === null || end === null) return false;
  if (start === end) return true;
  return start < end ? clock >= start && clock <= end : clock >= start || clock <= end;
};

export const buildLog = (actor, type, message) => ({
  at: new Date(),
  actor: text(actor, 120) || 'system',
  type: text(type, 40) || 'update',
  text: text(message, 500),
});

export const humanDocList = (docs, customDocTypes = []) => {
  const list = storedDocTypes(docs).map((doc) => docLabel(doc, customDocTypes));
  if (list.length <= 1) return list[0] || '';
  return `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
};

// True when the client already has this document as received/verified.
export const hasReceivedDoc = (receivedDocs, docType) => {
  const wanted = text(docType, 40).toUpperCase();
  return (Array.isArray(receivedDocs) ? receivedDocs : []).some(
    (doc) => String(doc?.docType || '').toUpperCase() === wanted && ['received', 'verified'].includes(String(doc?.status || 'received')),
  );
};

// A classified document is "expected" when the client's service needs it.
export const isDocRequired = (requiredDocs, docType) => {
  const wanted = text(docType, 60).toUpperCase();
  return storedDocTypes(requiredDocs).some((doc) => doc.toUpperCase() === wanted);
};

export const serializeCaClient = (client) => {
  const row = typeof client?.toObject === 'function' ? client.toObject() : { ...client };
  const missing = missingDocs(row);
  // Never expose storage keys; downloads always go through a signed URL.
  if (Array.isArray(row.receivedDocs)) {
    row.receivedDocs = row.receivedDocs.map((doc) => {
      if (!doc) return doc;
      const versions = Array.isArray(doc.versions)
        ? doc.versions.map((entry) => {
            if (!entry?.storage) return entry;
            const { publicId, ...safeVersionStorage } = entry.storage;
            return { ...entry, storage: safeVersionStorage };
          })
        : doc.versions;
      if (!doc.storage) return { ...doc, versions };
      const { publicId, ...safeStorage } = doc.storage;
      return { ...doc, storage: safeStorage, versions };
    });
  }
  let servicePrices = {};
  if (row.servicePrices instanceof Map) {
    servicePrices = Object.fromEntries(row.servicePrices);
  } else if (row.servicePrices && typeof row.servicePrices === 'object') {
    servicePrices = { ...row.servicePrices };
  }
  return { ...row, servicePrices, whatsappConsent: row.whatsappConsent || { status: 'unknown', at: null, source: 'manual', note: '', updatedBy: null }, dataConsent: row.dataConsent || { status: 'unknown', at: null, source: 'manual', note: '', updatedBy: null }, missingDocs: missing, docsComplete: missing.length === 0 };
};
