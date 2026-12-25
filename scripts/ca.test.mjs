import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import User from '../models/User.js';
import {
  CA_DEFAULT_SERVICE_TYPES,
  CA_DEFAULT_TEMPLATES,
  buildLog,
  docLabel,
  humanDocList,
  normalizeCustomDocTypes,
  hasReceivedDoc,
  isDocRequired,
  isReminderDue,
  isWithinBusinessHours,
  missingDocs,
  normalizeDocTypes,
  normalizeServiceTypes,
  normalizeStages,
  resolveTaskSteps,
  reminderJobId,
  resolveRequiredDocs,
  serializeCaClient,
} from '../services/caCore.js';
import { buildClassifyPrompt, classifyCaDocument, parseClassification } from '../services/caClassifier.js';
import { WORKFLOW_ACTIONS, WORKFLOW_TRIGGERS, matchesWorkflowConditions, normalizeWorkflowInput, workflowJobId, workflowMessage, workflowNextRunAt, workflowTaskTitle } from '../services/caWorkflows.js';
import {
  COMPLIANCE_DUE_BASES,
  SEED_RULES,
  dueDateForPeriod,
  normalizeRuleInput,
  parseFinancialYear,
  periodsForRule,
  ruleAppliesToPeriod,
  ruleChanged,
  ruleSnapshot,
} from '../services/caCompliance.js';
import {
  buildDeadlineDocs,
  deadlineReminderEmail,
  deadlineReminderMessage,
  effectiveDeadlineStatus,
  normalizeDeadlineStatus,
  ruleAppliesToClient,
  ruleMatchesClient,
} from '../services/caDeadlines.js';
import { DEFAULT_ESCALATION_DAYS, escalationCutoff, escalationMessage, normalizeEscalationDays } from '../services/caEscalations.js';
import { consentBlockReason, normalizeConsentInput } from '../services/caConsent.js';
import { deliverCaEmailFallback } from '../services/caEmailFallback.js';
import { channelsForNotification, normalizeNotificationEvents } from '../services/caNotificationPreferences.js';
import { isCaWebPushEnabled, isTrustedPushEndpoint } from '../services/caWebPush.js';
import { sendCaDocReminder } from '../services/caReminderSend.js';
import { financialYearLabel, formatInvoiceNumber, normalizeInvoiceInput } from '../services/caInvoices.js';
import { buildCaInvoicePdf } from '../services/caInvoicePdf.js';
import { nextRecurringDate, normalizeRecurringInput, recurringDueDate, recurringPeriod } from '../services/caRecurringInvoiceRules.js';
import { formatProposalNumber, normalizeProposalInput } from '../services/caProposals.js';
import { buildCaProposalPdf } from '../services/caProposalPdf.js';
import { hashProposalResponseToken, publicProposal } from '../services/caProposalAcceptance.js';
import { calculateCaInvoiceBalance, verifyRazorpayWebhookSignature } from '../services/caPaymentReconciliation.js';
import { invoiceReminderEmail, invoiceReminderSlot } from '../services/caInvoiceReminders.js';
import { buildCaReceiptPdf } from '../services/caReceipts.js';
import { getCaCollectionReport } from '../services/caCollectionReports.js';
import { hashPortalToken, normalizePortalEmail, portalClientIdAllowed, portalToken } from '../services/caPortalAuth.js';
import { normalizeCaProfile, normalizeSelectedServices } from '../services/caProfile.js';

test('missing docs ignores documents already received or verified', () => {
  const client = {
    requiredDocs: ['PAN_CARD', 'AADHAR_CARD', 'BANK_STATEMENT'],
    receivedDocs: [
      { docType: 'PAN_CARD', status: 'verified' },
      { docType: 'AADHAR_CARD', status: 'received' },
      { docType: 'BANK_STATEMENT', status: 'rejected' },
    ],
  };
  assert.deepEqual(missingDocs(client), ['BANK_STATEMENT']);
  assert.equal(serializeCaClient(client).docsComplete, false);
});

test('a client with every document has nothing missing', () => {
  const client = { requiredDocs: ['PAN_CARD', 'AADHAR_CARD'], receivedDocs: [{ docType: 'PAN_CARD' }, { docType: 'AADHAR_CARD' }] };
  assert.deepEqual(missingDocs(client), []);
  assert.equal(serializeCaClient(client).docsComplete, true);
});

test('reminders are only due for active clients with missing docs past the frequency', () => {
  const now = Date.parse('2026-10-22T12:00:00Z');
  const base = {
    requiredDocs: ['PAN_CARD'],
    receivedDocs: [],
    reminderConfig: { active: true, frequencyHours: 24, lastRemindedAt: null },
  };
  assert.equal(isReminderDue(base, now), true);
  assert.equal(isReminderDue({ ...base, reminderConfig: { ...base.reminderConfig, active: false } }, now), false);
  assert.equal(isReminderDue({ ...base, receivedDocs: [{ docType: 'PAN_CARD' }] }, now), false);
  assert.equal(isReminderDue({ ...base, reminderConfig: { ...base.reminderConfig, lastRemindedAt: new Date(now - 3600_000) } }, now), false);
  assert.equal(isReminderDue({ ...base, reminderConfig: { ...base.reminderConfig, lastRemindedAt: new Date(now - 25 * 3600_000) } }, now), true);
});

test('stage normalization keeps order and makes duplicate keys unique', () => {
  const stages = normalizeStages([
    { key: 'enquiry', label: 'Enquiry', order: 2 },
    { key: 'enquiry', label: 'Called', order: 0 },
    { label: 'Onboarded', order: 1 },
  ]);
  assert.deepEqual(stages.map((stage) => stage.label), ['Called', 'Onboarded', 'Enquiry']);
  assert.equal(new Set(stages.map((stage) => stage.key)).size, 3);
});

test('service type resolves its document checklist', () => {
  assert.deepEqual(resolveRequiredDocs('GST Registration', CA_DEFAULT_SERVICE_TYPES), ['PAN_CARD', 'AADHAR_CARD', 'ELECTRICITY_BILL', 'RENT_AGREEMENT', 'BANK_STATEMENT']);
  assert.deepEqual(resolveRequiredDocs('Unknown', CA_DEFAULT_SERVICE_TYPES), []);
});

test('service task templates fall back to defaults and keep an explicit empty list', () => {
  assert.equal(resolveTaskSteps('GST Return', []).length, 5, 'built-in GST Return steps are used');
  assert.equal(resolveTaskSteps('GST Return', [{ name: 'GST Return', taskSteps: [] }]).length, 0, 'an explicitly cleared template stays empty');
  assert.deepEqual(resolveTaskSteps('ITR Filing', [{ name: 'ITR Filing', taskSteps: ['Collect documents'] }]), ['Collect documents']);
  assert.deepEqual(resolveTaskSteps('Unknown', []), []);

  const parsed = normalizeServiceTypes([
    { name: 'GST Return', requiredDocs: [], taskSteps: ['  Step one  ', '', 'Step two'] },
  ]);
  assert.deepEqual(parsed[0].taskSteps, ['Step one', 'Step two']);
  const many = normalizeServiceTypes([{ name: 'GST Return', requiredDocs: [], taskSteps: Array.from({ length: 30 }, (_, index) => `Step ${index + 1}`) }]);
  assert.equal(many[0].taskSteps.length, 20, 'templates are capped at 20 steps');
});

test('multi-service onboarding accepts configured services once and rejects unknown services', () => {
  const catalog = [
    { name: 'GST Registration', requiredDocs: ['PAN_CARD'] },
    { name: 'ITR Filing', requiredDocs: ['FORM_16'] },
  ];
  assert.deepEqual(normalizeSelectedServices(['gst registration', 'ITR Filing', 'GST Registration'], catalog), {
    ok: true,
    services: ['GST Registration', 'ITR Filing'],
  });
  assert.equal(normalizeSelectedServices(['Not configured'], catalog).ok, false);
  assert.equal(normalizeSelectedServices('GST Registration', catalog).ok, false);
  assert.deepEqual(normalizeSelectedServices(['Other: Trademark Registration'], [...catalog, { name: 'Other', requiredDocs: [] }]), {
    ok: true,
    services: ['Other: Trademark Registration'],
  });
});

test('client serialization includes servicePrices map or object', () => {
  const client = serializeCaClient({
    name: 'Test Client',
    servicePrices: new Map([['GST Registration', 450000], ['ITR Filing', 250000]]),
  });
  assert.deepEqual(client.servicePrices, {
    'GST Registration': 450000,
    'ITR Filing': 250000,
  });
});

test('client profile keeps optional CIN and explicit key signatory fields', () => {
  const parsed = normalizeCaProfile({ cin: 'u12345mh2020ptc123456', keySignatory: { name: 'Asha Rao', role: 'Director' } });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.profile.cin, 'U12345MH2020PTC123456');
  assert.deepEqual(parsed.profile.keySignatory, { name: 'Asha Rao', role: 'Director' });
  const patched = normalizeCaProfile({ cin: '' }, parsed.profile);
  assert.equal(patched.profile.keySignatory.name, 'Asha Rao');
});

test('document type filtering rejects unknown values and dedupes', () => {
  assert.deepEqual(normalizeDocTypes(['pan_card', 'PAN_CARD', 'NOPE']), ['PAN_CARD']);
});

test('human document list reads naturally', () => {
  assert.equal(humanDocList(['PAN_CARD']), 'PAN Card');
  assert.equal(humanDocList(['AADHAR_CARD', 'BANK_STATEMENT']), 'Aadhaar Card and Bank Statement');
});

test('log entries keep a timestamp and trim long text', () => {
  const log = buildLog('  Priya  ', 'created', `Client ${'x'.repeat(600)}`);
  assert.ok(log.at instanceof Date);
  assert.equal(log.actor, 'Priya');
  assert.equal(log.text.length, 500);
});

test('business hours are read in the workspace timezone', () => {
  const settings = { timezone: 'Asia/Kolkata', businessStart: '09:00', businessEnd: '19:00' };
  assert.equal(isWithinBusinessHours(settings, new Date('2026-10-22T05:00:00Z')), true);
  assert.equal(isWithinBusinessHours(settings, new Date('2026-10-22T16:00:00Z')), false);
  assert.equal(isWithinBusinessHours({ ...settings, timezone: 'Not/AZone' }), false);
});

test('unknown document codes fall back to a readable label', () => {
  assert.equal(docLabel('PAN_CARD'), 'PAN Card');
  assert.equal(docLabel('SOMETHING_ELSE'), 'SOMETHING_ELSE');
});

test('document matching knows what is expected and what is already received', () => {
  assert.equal(isDocRequired(['PAN_CARD', 'AADHAR_CARD'], 'pan_card'), true);
  assert.equal(isDocRequired(['PAN_CARD'], 'FORM_16'), false);
  assert.equal(hasReceivedDoc([{ docType: 'PAN_CARD', status: 'received' }], 'PAN_CARD'), true);
  assert.equal(hasReceivedDoc([{ docType: 'PAN_CARD', status: 'rejected' }], 'PAN_CARD'), false);
});

test('reminder jobs are stable inside a 15-minute slot and unique across clients', () => {
  const at = new Date('2026-10-23T10:07:00Z').getTime();
  assert.equal(reminderJobId('client-a', at), reminderJobId('client-a', at + 5 * 60_000));
  assert.notEqual(reminderJobId('client-a', at), reminderJobId('client-a', at + 15 * 60_000));
  assert.notEqual(reminderJobId('client-a', at), reminderJobId('client-b', at));
});

test('document reminders use the approved language and do not record failed sends', async () => {
  const sent = [];
  const recorded = [];
  const client = {
    _id: 'client-1', name: 'Asha', phone: '+919999999999', requiredDocs: ['PAN_CARD'], receivedDocs: [],
    whatsappConsent: { status: 'opted_in' },
  };
  const settings = { channel: 'whatsapp', templates: { docReminder: { name: 'configured_name', language: 'en' } } };
  const deps = {
    gate: async () => ({ ok: true, templateName: 'approved_name', templateLanguage: 'en_US' }),
    getConnection: async () => ({ wabaId: 'waba' }),
    ensureConversation: async () => ({ contact: {}, conversation: {} }),
    sendTemplate: async (args) => { sent.push(args); return { _id: 'message-1' }; },
    persistReminder: async (message) => recorded.push(message),
  };
  const now = new Date('2026-10-26T10:00:00Z');
  const result = await sendCaDocReminder({ owner: 'owner-1', client, settings, now, deps });
  assert.deepEqual(result, { sent: true, whatsapp: true, voice: false });
  assert.equal(sent[0].templateName, 'approved_name');
  assert.equal(sent[0].templateLanguage, 'en_US');
  assert.deepEqual(recorded, ['WhatsApp']);

  deps.sendTemplate = async () => null;
  recorded.length = 0;
  const failed = await sendCaDocReminder({ owner: 'owner-1', client, settings, now, deps });
  assert.deepEqual(failed, { sent: false, reason: 'no-template' });
  assert.equal(recorded.length, 0, 'a provider failure does not advance the reminder timestamp');
});

test('document reminders stop when no documents remain or consent is missing', async () => {
  let attempted = 0;
  const client = { name: 'Asha', phone: '+919999999999', requiredDocs: ['PAN_CARD'], receivedDocs: [] };
  const settings = { channel: 'whatsapp', templates: { docReminder: { name: 'approved', language: 'en' } } };
  const deps = { gate: async () => { attempted += 1; return { ok: false, reason: 'no-consent' }; } };
  assert.deepEqual(
    await sendCaDocReminder({ owner: 'owner-1', client: { ...client, receivedDocs: [{ docType: 'PAN_CARD' }] }, settings, deps }),
    { sent: false, reason: 'complete' },
  );
  assert.deepEqual(await sendCaDocReminder({ owner: 'owner-1', client, settings, deps }), { sent: false, reason: 'no-consent' });
  assert.equal(attempted, 1);
});

test('invoice totals apply discounts and rounded tax in integer paise', () => {
  const parsed = normalizeInvoiceInput({ items: [
    { description: 'GST filing', quantity: 3, unitPricePaise: 10000, discountBps: 1000, taxBps: 1800 },
    { description: 'Filing fee', quantity: 1, unitPricePaise: 101, taxBps: 1800 },
  ] });
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.invoice.items.map((item) => ({ discount: item.discountPaise, tax: item.taxPaise, total: item.totalPaise })), [
    { discount: 3000, tax: 4860, total: 31860 },
    { discount: 0, tax: 18, total: 119 },
  ]);
  assert.equal(parsed.invoice.subtotalPaise, 30101);
  assert.equal(parsed.invoice.discountPaise, 3000);
  assert.equal(parsed.invoice.taxPaise, 4878);
  assert.equal(parsed.invoice.totalPaise, 31979);
});

test('invoice inputs reject invalid prices, discounts, tax and empty items', () => {
  assert.equal(normalizeInvoiceInput({ items: [] }).ok, false);
  assert.equal(normalizeInvoiceInput({ items: [{ description: 'Work', unitPricePaise: 1.5 }] }).ok, false);
  assert.equal(normalizeInvoiceInput({ items: [{ description: 'Work', unitPricePaise: 10, discountBps: 10001 }] }).ok, false);
  assert.equal(normalizeInvoiceInput({ items: [{ description: 'Work', unitPricePaise: 10, taxBps: 3000 }] }).ok, false);
});

test('invoice numbers use a workspace fiscal year and padded sequence', () => {
  assert.equal(financialYearLabel(new Date('2026-03-31T12:00:00Z')), '2025-26');
  assert.equal(financialYearLabel(new Date('2026-04-01T12:00:00Z')), '2026-27');
  assert.equal(financialYearLabel(new Date('2026-03-31T20:00:00Z'), 'Asia/Kolkata'), '2026-27');
  assert.equal(formatInvoiceNumber('2026-27', 42), 'INV/2026-27/0042');
});

test('invoice PDF contains the stored invoice number and calculated totals', () => {
  const normalized = normalizeInvoiceInput({ items: [{ description: 'GST filing', quantity: 1, unitPricePaise: 10001, taxBps: 1800 }] });
  const pdf = buildCaInvoicePdf({
    ...normalized.invoice,
    invoiceNumber: 'INV/2026-27/0001',
    financialYear: '2026-27',
    status: 'draft',
    client: { name: 'Asha Rao', phone: '+919999999999', email: 'asha@example.com' },
  });
  const body = pdf.toString('ascii');
  assert.equal(body.startsWith('%PDF-1.4'), true);
  assert.match(body, /INV\/2026-27\/0001/);
  assert.match(body, /INR 118\.01/);
  assert.match(body, /xref\n/);
});

test('recurring invoice dates clamp month ends and keep the requested cadence', () => {
  const jan31 = new Date('2027-01-31T12:00:00Z');
  const feb28 = nextRecurringDate(jan31, 'monthly', 31);
  assert.equal(feb28.toISOString(), '2027-02-28T12:00:00.000Z');
  assert.equal(nextRecurringDate(feb28, 'monthly', 31).toISOString(), '2027-03-31T12:00:00.000Z');
  assert.equal(nextRecurringDate(jan31, 'quarterly', 31).toISOString(), '2027-04-30T12:00:00.000Z');
  assert.equal(nextRecurringDate(new Date('2028-02-29T12:00:00Z'), 'yearly', 29).toISOString(), '2029-02-28T12:00:00.000Z');
  assert.equal(recurringPeriod(jan31), '2027-01');
  assert.equal(recurringDueDate(jan31, 14).toISOString(), '2027-02-14T12:00:00.000Z');
});

test('recurring invoice schedule validates its cadence, date and item amounts', () => {
  const valid = normalizeRecurringInput({
    name: 'Monthly retainer', frequency: 'monthly', nextRunAt: '2027-01-31T12:00:00Z', dayOfMonth: 31, dueInDays: 14,
    items: [{ description: 'Accounting retainer', quantity: 1, unitPricePaise: 100000, taxBps: 1800 }],
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.schedule.items[0].unitPricePaise, 100000);
  assert.equal(normalizeRecurringInput({ name: 'Bad cadence', frequency: 'weekly', nextRunAt: '2027-01-31', items: [{ description: 'Fee', unitPricePaise: 100 }] }).ok, false);
  assert.equal(normalizeRecurringInput({ name: 'Bad date', frequency: 'monthly', nextRunAt: 'bad', items: [{ description: 'Fee', unitPricePaise: 100 }] }).ok, false);
});

test('proposal details validate and reuse rounded fee totals', () => {
  const parsed = normalizeProposalInput({
    recipient: { name: 'Asha Rao', email: 'ASHA@example.com', business: 'Asha Traders' },
    service: 'GST Returns', financialYear: '2026-27', scope: 'Monthly return preparation and filing.', terms: 'Due within 14 days.',
    items: [{ description: 'Monthly GST return', quantity: 1, unitPricePaise: 10001, taxBps: 1800 }],
  });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.proposal.recipient.email, 'asha@example.com');
  assert.equal(parsed.proposal.totalPaise, 11801);
  assert.equal(normalizeProposalInput({ ...parsed.proposal, recipient: { name: 'Asha', email: 'bad' } }).ok, false);
  assert.equal(normalizeProposalInput({ ...parsed.proposal, financialYear: '2026/27' }).ok, false);
  assert.equal(formatProposalNumber('2026-27', 7), 'PROP/2026-27/0007');
});

test('proposal PDF includes its stored scope, fee and total', () => {
  const parsed = normalizeProposalInput({ recipient: { name: 'Asha', email: 'asha@example.com' }, service: 'GST Returns', financialYear: '2026-27', scope: 'Monthly returns and filing.', terms: 'Payment due in 14 days.', items: [{ description: 'GST service', quantity: 1, unitPricePaise: 10001, taxBps: 1800 }] });
  const pdf = buildCaProposalPdf({ ...parsed.proposal, proposalNumber: 'PROP/2026-27/0001' }).toString('ascii');
  assert.equal(pdf.startsWith('%PDF-1.4'), true);
  assert.match(pdf, /PROP\/2026-27\/0001/);
  assert.match(pdf, /Monthly returns and filing/);
  assert.match(pdf, /TOTAL: INR 118\.01/);
});

test('proposal response tokens are hashed and public proposal data excludes internal records', () => {
  const token = 'opaque-response-token';
  const proposal = publicProposal({
    proposalNumber: 'PROP/2026-27/0001', recipient: { name: 'Asha', email: 'private@example.com', phone: '+919999999999' },
    service: 'GST Returns', scope: 'Monthly filing', terms: '', items: [], subtotalPaise: 100, discountPaise: 0,
    taxPaise: 0, totalPaise: 100, status: 'sent', expiresAt: null, acceptanceStatus: 'pending',
    owner: 'private-owner', acceptedClientId: 'private-client', acceptanceTokenHash: hashProposalResponseToken(token),
  });
  assert.notEqual(hashProposalResponseToken(token), token);
  assert.equal(hashProposalResponseToken(token), hashProposalResponseToken(token));
  assert.deepEqual(Object.keys(proposal).sort(), ['acceptanceStatus', 'discountPaise', 'expiresAt', 'items', 'proposalNumber', 'recipient', 'scope', 'service', 'status', 'subtotalPaise', 'taxPaise', 'terms', 'totalPaise'].sort());
  assert.equal(proposal.recipient.email, undefined);
});

test('CA payment webhooks require the exact Razorpay signature', () => {
  const raw = Buffer.from('{"event":"payment.captured"}');
  const secret = 'ca-test-webhook-secret';
  const signature = crypto.createHmac('sha256', secret).update(raw).digest('hex');
  assert.equal(verifyRazorpayWebhookSignature(raw, signature, secret), true);
  assert.equal(verifyRazorpayWebhookSignature(raw, signature, 'wrong-secret'), false);
  assert.equal(verifyRazorpayWebhookSignature(Buffer.from(`${raw} `), signature, secret), false);
  assert.equal(verifyRazorpayWebhookSignature(raw, '', secret), false);
});

test('CA invoice balances handle partial capture, full payment and refunds in integer paise', () => {
  const first = calculateCaInvoiceBalance({ totalPaise: 10001, paidPaise: 0, capturedPaise: 4000 });
  assert.deepEqual(first, { paidPaise: 4000, outstandingPaise: 6001, status: 'partially_paid' });
  const paid = calculateCaInvoiceBalance({ totalPaise: 10001, paidPaise: first.paidPaise, capturedPaise: 6001 });
  assert.deepEqual(paid, { paidPaise: 10001, outstandingPaise: 0, status: 'paid' });
  const refunded = calculateCaInvoiceBalance({ totalPaise: 10001, paidPaise: paid.paidPaise, refundedPaise: 2500 });
  assert.deepEqual(refunded, { paidPaise: 7501, outstandingPaise: 2500, status: 'partially_paid' });
});

test('invoice reminders have one pre-due slot and weekly overdue slots, and stop when paid', () => {
  const now = new Date('2026-10-26T12:00:00.000Z');
  const invoice = { _id: 'invoice-1', status: 'sent', paidPaise: 2500, totalPaise: 10000, dueAt: new Date('2026-10-28T12:00:00.000Z') };
  assert.equal(invoiceReminderSlot(invoice, now).kind, 'before_due');
  assert.equal(invoiceReminderSlot(invoice, now).dedupeKey, invoiceReminderSlot(invoice, new Date('2026-10-27T12:00:00.000Z')).dedupeKey);
  const overdue = { ...invoice, status: 'overdue', dueAt: new Date('2026-10-24T12:00:00.000Z') };
  assert.equal(invoiceReminderSlot(overdue, now).slot, 0);
  assert.equal(invoiceReminderSlot({ ...overdue, dueAt: new Date('2026-10-17T12:00:00.000Z') }, now).slot, 1);
  assert.equal(invoiceReminderSlot({ ...overdue, status: 'paid', paidPaise: 10000 }, now), null);
  assert.match(invoiceReminderEmail({ invoice, client: { name: 'Asha' }, kind: 'before_due', paymentUrl: 'https://pay.example/link' }).text, /Outstanding balance: INR 75\.00/);
});

test('receipt PDF reports payment, refund and net received amounts', () => {
  const pdf = buildCaReceiptPdf({ receiptNumber: 'RCP/2026-27/00001', invoice: { invoiceNumber: 'INV/2026-27/00001' }, client: { name: 'Asha' }, providerPaymentId: 'pay_test_1', amountPaise: 10000, refundedPaise: 2500, paidAt: new Date('2026-10-26T00:00:00Z'), status: 'partially_refunded' }).toString('ascii');
  assert.ok(pdf.startsWith('%PDF-1.4'));
  assert.match(pdf, /RCP\/2026-27\/00001/);
  assert.match(pdf, /INR 75\.00/);
});

test('collection reports total issued invoices and flag receipt differences', async () => {
  const calls = [];
  const invoiceRows = [
    { _id: 'i1', client: { _id: 'c1', name: 'Asha' }, totalPaise: 10000, paidPaise: 7000 },
    { _id: 'i2', client: { _id: 'c1', name: 'Asha' }, totalPaise: 5000, paidPaise: 0 },
    { _id: 'i3', client: { _id: 'c2', name: 'Ravi' }, totalPaise: 8000, paidPaise: 3000 },
  ];
  const invoiceQuery = { populate() { return this; }, sort() { return this; }, limit() { return this; }, lean() { return Promise.resolve(invoiceRows); } };
  const receiptQuery = { select() { return this; }, lean() { return Promise.resolve([{ invoice: 'i1', amountPaise: 7000, refundedPaise: 0 }, { invoice: 'i3', amountPaise: 3000, refundedPaise: 0 }]); } };
  const report = await getCaCollectionReport({ owner: 'owner', invoicesModel: { find: (...args) => { calls.push(args); return invoiceQuery; } }, receiptsModel: { find: (...args) => { calls.push(args); return receiptQuery; } } });
  assert.equal(report.summary.invoicedPaise, 23000);
  assert.equal(report.summary.collectedPaise, 10000);
  assert.equal(report.summary.outstandingPaise, 13000);
  assert.equal(report.summary.reconciled, true);
  assert.equal(report.clients[0].clientName, 'Asha');
  assert.equal(calls.length, 2);
});

test('portal auth normalizes email and stores only a digest of high-entropy tokens', () => {
  const token = portalToken();
  assert.equal(normalizePortalEmail('  CLIENT@Example.com '), 'client@example.com');
  assert.ok(token.length >= 40);
  assert.notEqual(hashPortalToken(token), token);
  assert.equal(hashPortalToken(token), hashPortalToken(token));
});

test('portal client scope rejects a different client ID from the authenticated principal', () => {
  const principal = { owner: 'workspace-1', client: 'client-1' };
  assert.equal(portalClientIdAllowed({ principal }), true);
  assert.equal(portalClientIdAllowed({ principal, clientId: 'client-1' }), true);
  assert.equal(portalClientIdAllowed({ principal, clientId: 'client-2' }), false);
  assert.equal(portalClientIdAllowed({ principal: null, clientId: 'client-1' }), false);
});

test('custom documents get stable keys, unique labels and reject built-ins', () => {
  const rows = normalizeCustomDocTypes([
    { key: '', label: 'Share Purchase Agreement' },
    { key: '', label: 'share purchase agreement' },
    { key: '', label: 'PAN Card' },
    { key: 'CUSTOM_GST_NOTICE', label: 'GST Notice' },
    { key: 'CUSTOM_GST_NOTICE', label: 'GST Notice Copy' },
  ]);
  assert.deepEqual(rows, [
    { key: 'CUSTOM_SHARE_PURCHASE_AGREEMENT', label: 'Share Purchase Agreement' },
    { key: 'CUSTOM_GST_NOTICE', label: 'GST Notice' },
  ]);
});

test('custom document keys work in client checklists, labels and reminders', () => {
  const customDocTypes = [{ key: 'CUSTOM_SHARE_PURCHASE_AGREEMENT', label: 'Share Purchase Agreement' }];
  const client = {
    requiredDocs: ['PAN_CARD', 'CUSTOM_SHARE_PURCHASE_AGREEMENT'],
    receivedDocs: [{ docType: 'CUSTOM_SHARE_PURCHASE_AGREEMENT', status: 'received' }],
  };
  assert.deepEqual(missingDocs(client), ['PAN_CARD']);
  assert.equal(docLabel('CUSTOM_SHARE_PURCHASE_AGREEMENT', customDocTypes), 'Share Purchase Agreement');
  assert.equal(docLabel('CUSTOM_UNKNOWN'), 'CUSTOM_UNKNOWN');
  assert.equal(humanDocList(['PAN_CARD', 'CUSTOM_SHARE_PURCHASE_AGREEMENT'], customDocTypes), 'PAN Card and Share Purchase Agreement');
});

test('classifier accepts custom document types and returns the stored key', () => {
  const result = parseClassification(
    JSON.stringify({ docType: 'custom_share_purchase_agreement', confidence: 0.9, extractedId: 'AGR-1' }),
    ['PAN_CARD', 'CUSTOM_SHARE_PURCHASE_AGREEMENT'],
  );
  assert.equal(result.docType, 'CUSTOM_SHARE_PURCHASE_AGREEMENT');
});

test('classifier JSON is parsed from plain text, code fences and stray prose', () => {
  assert.deepEqual(parseClassification('{"docType":"pan_card","confidence":0.9,"extractedId":"ABCDE1234F","reason":"pan"}'), { docType: 'PAN_CARD', confidence: 0.9, extractedId: 'ABCDE1234F', holderName: '', isReadable: true, reason: 'pan' });
  assert.equal(parseClassification('```json\n{"docType":"AADHAR_CARD","confidence":2}\n```').docType, 'AADHAR_CARD');
  assert.equal(parseClassification('here you go: {"docType":"BANK_STATEMENT","confidence":0.5} thanks').docType, 'BANK_STATEMENT');
});

test('parseClassification extracts holderName and isReadable fields', () => {
  const result = parseClassification('{"docType":"PAN_CARD","confidence":0.95,"extractedId":"ABCDE1234F","holderName":"Ravi Kumar","isReadable":true,"reason":"clear"}');
  assert.equal(result.holderName, 'Ravi Kumar');
  assert.equal(result.isReadable, true);
});

test('parseClassification defaults isReadable to true when absent', () => {
  const result = parseClassification('{"docType":"PAN_CARD","confidence":0.8,"extractedId":"","holderName":"","reason":"ok"}');
  assert.equal(result.isReadable, true);
});

test('parseClassification accepts isReadable false for unreadable files', () => {
  const result = parseClassification('{"docType":"OTHER","confidence":0,"extractedId":"","holderName":"","isReadable":false,"reason":"corrupted"}');
  assert.equal(result.isReadable, false);
});

test('classifier output is rejected when unusable or outside the allowed list', () => {
  assert.equal(parseClassification('not json at all'), null);
  assert.equal(parseClassification('{"docType":"PASSPORT","confidence":0.9}'), null);
  assert.equal(parseClassification('{"confidence":0.9}'), null);
});

test('classifyCaDocument reads the file and returns a validated result', async () => {
  let promptSeen = '';
  const generate = async ({ parts }) => {
    promptSeen = parts[0].text;
    return '{"docType":"RENT_AGREEMENT","confidence":0.72,"extractedId":"","reason":"rental contract"}';
  };
  const result = await classifyCaDocument({ buffer: Buffer.from('fake-pdf'), mimeType: 'application/pdf', clientName: 'Ravi', serviceType: 'GST Registration', generate });
  assert.equal(result.docType, 'RENT_AGREEMENT');
  assert.equal(result.confidence, 0.72);
  assert.match(promptSeen, /GST Registration/);
  assert.match(promptSeen, /PAN_CARD \(PAN Card\)/);
});

test('classifyCaDocument skips files that are empty or too large to inline', async () => {
  const generate = async () => { throw new Error('must not be called'); };
  assert.equal(await classifyCaDocument({ buffer: Buffer.alloc(0), mimeType: 'image/png', generate }), null);
  assert.equal(await classifyCaDocument({ buffer: Buffer.alloc(16 * 1024 * 1024), mimeType: 'image/png', generate }), null);
});

test('buildClassifyPrompt includes the document type options', () => {
  const prompt = buildClassifyPrompt({ docTypes: ['PAN_CARD', 'AADHAR_CARD', 'BANK_STATEMENT'], customDocTypes: [] });
  assert.match(prompt, /PAN_CARD \(PAN Card\)/);
  assert.match(prompt, /AADHAR_CARD \(Aadhaar Card\)/);
  assert.match(prompt, /BANK_STATEMENT \(Bank Statement\)/);
});

test('buildClassifyPrompt includes client name and service type when provided', () => {
  const prompt = buildClassifyPrompt({ docTypes: ['PAN_CARD'], customDocTypes: [], clientName: 'Ravi Kumar', serviceType: 'GST Registration' });
  assert.match(prompt, /Ravi Kumar/);
  assert.match(prompt, /GST Registration/);
});

test('buildClassifyPrompt instructs the model to treat document content as untrusted', () => {
  const prompt = buildClassifyPrompt({ docTypes: ['PAN_CARD'], customDocTypes: [] });
  assert.match(prompt, /untrusted content/i);
  assert.match(prompt, /ignore.*instructions/i);
});

test('staff passwords are stored as bcrypt hashes by the user model', async () => {
  const user = new User({ name: 'CA Assistant', email: 'assistant@example.com', password: 'secret123' });
  await new Promise((resolve, reject) => User.schema.s.hooks.execPre('save', user, (error) => (error ? reject(error) : resolve())));
  assert.match(String(user.password), /^\$2[aby]\$/);
  assert.notEqual(user.password, 'secret123');
  assert.equal(await user.isPasswordCorrect('secret123'), true);
});

test('workflow conditions honour stage, service and pending document counts', () => {
  const client = { stage: 'qualified', serviceType: 'GST Registration', services: ['GST Registration'], requiredDocs: ['PAN_CARD', 'AADHAR_CARD', 'BANK_STATEMENT'], receivedDocs: [] };
  const workflow = { conditions: { stages: ['qualified'], services: ['GST Registration'], minPendingDocs: 2 } };
  assert.equal(matchesWorkflowConditions(workflow, client, 3), true);
  assert.equal(matchesWorkflowConditions(workflow, client, 1), false);
  assert.equal(matchesWorkflowConditions({ conditions: { ...workflow.conditions, stages: ['proposal'] } }, client, 3), false);
  assert.equal(matchesWorkflowConditions({ conditions: { ...workflow.conditions, services: ['ITR Filing'] } }, client, 3), false);
  assert.equal(matchesWorkflowConditions({ conditions: {} }, { stage: 'new' }, 1), true);
  assert.equal(matchesWorkflowConditions({ conditions: { minPendingDocs: 1 } }, { stage: 'new' }, 0), false);
});

test('workflow input is normalized and rejects unsafe values', () => {
  const missingName = normalizeWorkflowInput({ name: '   ' });
  assert.equal(missingName.ok, false);
  const badAction = normalizeWorkflowInput({ name: 'Chase docs', actions: [{ type: 'send_sms' }] });
  assert.equal(badAction.ok, false);
  const parsed = normalizeWorkflowInput({
    name: '  Chase GST documents  ',
    conditions: { stages: ['qualified', 'qualified', 'proposal'], services: 'not-an-array', minPendingDocs: 500 },
    actions: [{ type: 'notify', recipient: 'assignee', message: 'Chase {client}' }],
    schedule: { everyMinutes: 1 },
  });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.workflow.name, 'Chase GST documents');
  assert.deepEqual(parsed.workflow.conditions.stages, ['qualified', 'proposal']);
  assert.deepEqual(parsed.workflow.conditions.services, []);
  assert.equal(parsed.workflow.conditions.minPendingDocs, 100);
  assert.equal(parsed.workflow.schedule.everyMinutes, 15);
  assert.equal(parsed.workflow.actions[0].recipient, 'assignee');
  assert.equal(parsed.workflow.enabled, true);
});

test('workflow job ids stay stable inside one schedule window and change in the next', () => {
  const start = Date.UTC(2026, 9, 26, 10, 0, 0);
  const first = workflowJobId('wf-1', start, 60);
  const sameWindow = workflowJobId('wf-1', start + 30 * 60_000, 60);
  const nextWindow = workflowJobId('wf-1', start + 61 * 60_000, 60);
  assert.equal(first, sameWindow);
  assert.notEqual(first, nextWindow);
  assert.equal(new Date(workflowNextRunAt(new Date(start), 60)).toISOString(), '2026-10-26T11:00:00.000Z');
});

test('workflow messages name the client and fall back to a clear reminder', () => {
  assert.equal(workflowMessage({ message: 'Please chase {client} today.' }, { name: 'Ravi' }), 'Please chase Ravi today.');
  assert.equal(workflowMessage({ message: '' }, { name: 'Ravi' }), 'Ravi still has documents pending.');
  assert.equal(workflowMessage({ message: '' }, {}), 'This client still has documents pending.');
});

test('every planned workflow trigger can be saved', () => {
  for (const trigger of WORKFLOW_TRIGGERS) {
    const parsed = normalizeWorkflowInput({ name: `Rule for ${trigger}`, trigger });
    assert.equal(parsed.ok, true, trigger);
    assert.equal(parsed.workflow.trigger, trigger);
  }
  assert.equal(normalizeWorkflowInput({ name: 'Bad trigger', trigger: 'payment.failed' }).ok, false);
});

test('five trigger and action combinations are accepted by the catalog', () => {
  const combos = [
    ['client.created', 'notify_staff'],
    ['document.missing', 'create_task'],
    ['document.uploaded', 'send_email'],
    ['task.due', 'escalate'],
    ['invoice.due', 'stop_workflow'],
  ];
  for (const [trigger, action] of combos) {
    const parsed = normalizeWorkflowInput({ name: `${trigger} ${action}`, trigger, actions: [{ type: action }] });
    assert.equal(parsed.ok, true, `${trigger}/${action}`);
    assert.equal(parsed.workflow.actions[0].type, action);
    assert.ok(WORKFLOW_ACTIONS.includes(action));
  }
  assert.equal(normalizeWorkflowInput({ name: 'Bad action', actions: [{ type: 'send_sms' }] }).ok, false);
});

test('workflow actions get sensible recipient and schedule defaults', () => {
  const email = normalizeWorkflowInput({ name: 'Email client', trigger: 'document.uploaded', actions: [{ type: 'send_email' }] });
  assert.equal(email.workflow.actions[0].recipient, 'client');
  assert.equal(email.workflow.conditions.minPendingDocs, 0);
  const missing = normalizeWorkflowInput({ name: 'Chase docs', trigger: 'document.missing' });
  assert.equal(missing.workflow.conditions.minPendingDocs, 1);
  const task = normalizeWorkflowInput({ name: 'Make task', actions: [{ type: 'create_task', dueInHours: 9999, title: 'Call {client}' }] });
  assert.equal(task.workflow.actions[0].dueInHours, 720);
  assert.equal(workflowTaskTitle(task.workflow.actions[0], { name: 'Ravi' }), 'Call Ravi');
  const legacy = normalizeWorkflowInput({ name: 'Old rule', actions: [{ type: 'notify' }] });
  assert.equal(legacy.workflow.actions[0].type, 'notify_staff');
  assert.equal(legacy.workflow.actions[0].recipient, 'owner');
});

test('compliance rule input validates the essentials', () => {
  assert.equal(normalizeRuleInput({}).ok, false, 'name and service are required');
  assert.equal(normalizeRuleInput({ name: 'GSTR-3B' }).ok, false, 'service is required');
  assert.equal(normalizeRuleInput({ name: 'X', service: 'GST Return', frequency: 'yearly' }).ok, false, 'unknown frequency');
  assert.equal(normalizeRuleInput({ name: 'X', service: 'Y', dueDateRule: { basis: 'mystery' } }).ok, false, 'unknown due basis');
  assert.equal(normalizeRuleInput({ name: 'X', service: 'Y', dueDateRule: { basis: 'day_of_month', day: 40 } }).ok, false, 'day out of range');
  assert.equal(normalizeRuleInput({ name: 'X', service: 'Y', effectiveFrom: '2026-04-01', effectiveTo: '2025-04-01' }).ok, false, 'range reversed');

  const ok = normalizeRuleInput({
    name: 'GSTR-3B monthly return',
    service: 'GST Return',
    frequency: 'monthly',
    dueDateRule: { basis: 'day_after_period_month', day: 20, monthsAfterPeriod: 99 },
    sourceNote: 'CGST Rules, Rule 61(4).',
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.rule.dueDateRule.monthsAfterPeriod, 6, 'months after the period are clamped');
  assert.equal(ok.rule.dueDateRule.day, 20);
});

test('compliance periods cover the April to March year for every frequency', () => {
  assert.equal(parseFinancialYear('2025-26').start.toISOString().slice(0, 10), '2025-04-01');
  assert.equal(parseFinancialYear('2025-2026').end.toISOString().slice(0, 10), '2026-03-31');
  assert.equal(parseFinancialYear('junk'), null);

  const monthly = periodsForRule({ frequency: 'monthly' }, '2025-26');
  assert.equal(monthly.length, 12);
  assert.equal(monthly[0].start.toISOString().slice(0, 10), '2025-04-01');
  assert.equal(monthly[0].end.toISOString().slice(0, 10), '2025-04-30');
  assert.equal(monthly[2].label, 'June 2025');
  assert.equal(monthly[11].end.toISOString().slice(0, 10), '2026-03-31');
  assert.equal(periodsForRule({ frequency: 'quarterly' }, '2025-2026').length, 4);
  assert.equal(periodsForRule({ frequency: 'half_yearly' }, '2025-26').length, 2);
  const annual = periodsForRule({ frequency: 'annual' }, '2025-26');
  assert.equal(annual.length, 1);
  assert.equal(annual[0].label, 'FY 2025-26');
  assert.deepEqual(periodsForRule({ frequency: 'annual' }, 'junk'), []);
});

test('due dates follow the rule for the matching period', () => {
  const monthly = periodsForRule({ frequency: 'monthly' }, '2025-26');
  const june = monthly.find((period) => period.start.toISOString().startsWith('2025-06-01'));
  const quarterly = periodsForRule({ frequency: 'quarterly' }, '2025-26');
  const q1 = quarterly[0];
  const annual = periodsForRule({ frequency: 'annual' }, '2025-26')[0];

  const gstr3b = normalizeRuleInput({ name: 'GSTR-3B', service: 'GST Return', frequency: 'monthly', dueDateRule: { basis: 'day_after_period_month', day: 20 } });
  assert.equal(dueDateForPeriod(gstr3b.rule, june, '2025-26').toISOString().slice(0, 10), '2025-07-20');

  const advanceTax = normalizeRuleInput({ name: 'Advance tax', service: 'Other', frequency: 'quarterly', dueDateRule: { basis: 'day_of_month', day: 15 } });
  assert.equal(dueDateForPeriod(advanceTax.rule, q1, '2025-26').toISOString().slice(0, 10), '2025-06-15');

  const itr = normalizeRuleInput({ name: 'ITR', service: 'ITR Filing', frequency: 'annual', dueDateRule: { basis: 'fixed_date', day: 31, month: 7 } });
  assert.equal(dueDateForPeriod(itr.rule, annual, '2025-26').toISOString().slice(0, 10), '2025-07-31');

  const januaryDue = normalizeRuleInput({ name: 'January rule', service: 'Other', frequency: 'annual', dueDateRule: { basis: 'fixed_date', day: 31, month: 1 } });
  assert.equal(dueDateForPeriod(januaryDue.rule, annual, '2025-26').toISOString().slice(0, 10), '2026-01-31');

  const leapClamp = normalizeRuleInput({ name: 'Leap rule', service: 'Other', frequency: 'annual', dueDateRule: { basis: 'fixed_date', day: 31, month: 2 } });
  assert.equal(dueDateForPeriod(leapClamp.rule, annual, '2025-26').toISOString().slice(0, 10), '2026-02-28');

  const afterEnd = normalizeRuleInput({ name: 'Late filing', service: 'Other', frequency: 'monthly', dueDateRule: { basis: 'days_after_period_end', offsetDays: 7 } });
  assert.equal(dueDateForPeriod(afterEnd.rule, june, '2025-26').toISOString().slice(0, 10), '2025-07-07');

  const fyStart = normalizeRuleInput({ name: 'Year start', service: 'Other', frequency: 'annual', dueDateRule: { basis: 'days_after_fy_start', offsetDays: 0 } });
  assert.equal(dueDateForPeriod(fyStart.rule, annual, '2025-26').toISOString().slice(0, 10), '2025-04-01');

  for (const basis of COMPLIANCE_DUE_BASES) {
    assert.ok(typeof basis === 'string');
  }
});

test('rules respect their effective dates', () => {
  const annual = periodsForRule({ frequency: 'annual' }, '2025-26')[0];
  const always = { effectiveFrom: null, effectiveTo: null };
  assert.equal(ruleAppliesToPeriod(always, annual), true);
  assert.equal(ruleAppliesToPeriod({ effectiveFrom: '2026-01-01', effectiveTo: null }, annual), false, 'starts after the period begins');
  assert.equal(ruleAppliesToPeriod({ effectiveFrom: null, effectiveTo: '2025-01-01' }, annual), false, 'ended before the period');
  assert.equal(ruleAppliesToPeriod({ effectiveFrom: '2025-04-01', effectiveTo: '2026-03-31' }, annual), true);
  const monthly = periodsForRule({ frequency: 'monthly' }, '2025-26');
  const june = monthly.find((period) => period.start.toISOString().startsWith('2025-06-01'));
  assert.equal(ruleAppliesToPeriod({ effectiveFrom: '2026-01-01', effectiveTo: null }, june), false, 'a mid-year rule waits for later periods');
  assert.equal(ruleAppliesToPeriod({ effectiveFrom: '2025-06-01', effectiveTo: null }, june), true, 'the month it starts counts');
});

test('a rule is versioned only when its content changes', () => {
  const parsed = normalizeRuleInput({ name: 'GSTR-3B', service: 'GST Return', frequency: 'monthly', dueDateRule: { basis: 'day_after_period_month', day: 20 } });
  const current = { version: 3, ...parsed.rule, sourceNote: '' };
  const unchanged = normalizeRuleInput({ name: 'GSTR-3B', service: 'GST Return', frequency: 'monthly', dueDateRule: { basis: 'day_after_period_month', day: 20, monthsAfterPeriod: 1 } }, current);
  assert.equal(ruleChanged(current, unchanged.rule), false, 'equivalent input is not a new version');

  const renamed = normalizeRuleInput({ ...parsed.rule, name: 'GSTR-3B summary' }, current);
  assert.equal(ruleChanged(current, renamed.rule), true, 'a new name is a new version');
  const reday = normalizeRuleInput({ ...parsed.rule, dueDateRule: { basis: 'day_after_period_month', day: 18 } }, current);
  assert.equal(ruleChanged(current, reday.rule), true, 'a new due day is a new version');

  const snapshot = ruleSnapshot(current, null);
  assert.equal(snapshot.version, 3);
  assert.equal(snapshot.name, 'GSTR-3B');
  assert.equal(snapshot.dueDateRule.day, 20);
  assert.ok(snapshot.changedAt instanceof Date);
});

test('seeded compliance rules are complete, unique and come switched off', () => {
  assert.ok(SEED_RULES.length >= 5, 'the firm gets a useful starting set');
  const names = new Set();
  for (const seed of SEED_RULES) {
    const parsed = normalizeRuleInput(seed);
    assert.equal(parsed.ok, true, `${seed.name} normalizes`);
    assert.ok(seed.sourceNote.length > 20, `${seed.name} explains where the date comes from`);
    assert.equal(names.has(seed.name.toLowerCase()), false, `${seed.name} is unique`);
    names.add(seed.name.toLowerCase());
  }
});

test('a rule reaches a client through a matching engagement or service', () => {
  const rule = { service: 'GST Return', active: true };
  assert.equal(ruleMatchesClient(rule, { serviceType: 'ITR Filing' }, [{ service: 'gst return' }]), true, 'engagement match ignores case');
  assert.equal(ruleMatchesClient(rule, { serviceType: 'gst return', services: [] }, []), true, 'client service matches');
  assert.equal(ruleMatchesClient(rule, { serviceType: 'ITR Filing', services: [] }, [{ service: 'ITR Filing' }]), false);
  assert.equal(ruleAppliesToClient({ ...rule, active: false }, { serviceType: 'GST Return' }, []), false, 'draft rules never reach clients');
});

test('deadlines are generated once per period for the financial year', () => {
  const parsed = normalizeRuleInput({ name: 'GSTR-3B', service: 'GST Return', frequency: 'monthly', dueDateRule: { basis: 'day_after_period_month', day: 20 } });
  const engagement = { _id: 'eng1', service: 'GST Return', assignedEmployeeId: 'staff1' };
  const client = { _id: 'client1', serviceType: 'GST Return', services: ['GST Return'] };
  const docs = buildDeadlineDocs({
    owner: 'owner1',
    client,
    engagements: [engagement],
    rule: { ...parsed.rule, _id: 'rule1' },
    financialYear: '2026-27',
    actorId: 'actor1',
  });
  assert.equal(docs.length, 12, 'one deadline per month');
  assert.equal(new Set(docs.map((doc) => doc.periodKey)).size, 12, 'period keys are unique, so duplicates are impossible');
  assert.equal(docs.filter((doc) => doc.dueAt).length, 12, 'every deadline has a due date');
  assert.equal(docs.every((doc) => doc.status === 'upcoming'), true);
  assert.equal(docs.every((doc) => doc.engagement === 'eng1'), true, 'linked to the matching engagement');
  assert.equal(docs.every((doc) => doc.assignedTo === 'staff1'), true, 'inherited the engagement assignee');

  const noMatch = buildDeadlineDocs({ owner: 'o', client: { _id: 'c', serviceType: 'ITR Filing' }, engagements: [], rule: { ...parsed.rule, _id: 'r' }, financialYear: 'junk' });
  assert.deepEqual(noMatch, [], 'an unusable financial year generates nothing');
});

test('a past deadline reads as overdue and only completed stays completed', () => {
  const now = Date.parse('2026-10-26T00:00:00Z');
  assert.equal(effectiveDeadlineStatus({ status: 'upcoming', dueAt: '2026-10-01' }, now), 'overdue');
  assert.equal(effectiveDeadlineStatus({ status: 'in_progress', dueAt: '2026-11-01' }, now), 'in_progress');
  assert.equal(effectiveDeadlineStatus({ status: 'completed', dueAt: '2026-10-01' }, now), 'completed', 'finishing late does not flip back');
  assert.equal(normalizeDeadlineStatus('awaiting_client'), 'awaiting_client');
  assert.equal(normalizeDeadlineStatus('ready_for_review'), 'ready_for_review');
  assert.equal(normalizeDeadlineStatus('overdue'), null, 'overdue is derived, never stored');
  assert.equal(normalizeDeadlineStatus('nonsense'), null);
});

test('deadline reminders count down, warn once and email the client clearly', () => {
  const now = new Date('2026-10-26T00:00:00Z');
  const row = { ruleName: 'GSTR-3B', periodLabel: 'October 2026', dueAt: '2026-10-27T00:00:00Z', financialYear: '2026-27' };
  assert.equal(deadlineReminderMessage(row, now), 'GSTR-3B (October 2026) is due tomorrow');
  assert.equal(deadlineReminderMessage({ ...row, dueAt: '2026-10-30T00:00:00Z' }, now), 'GSTR-3B (October 2026) is due in 4 days');
  assert.equal(deadlineReminderMessage({ ...row, dueAt: '2026-10-20T00:00:00Z' }, now), 'GSTR-3B (October 2026) is overdue');
  assert.equal(deadlineReminderMessage({ ...row, periodLabel: '' }, now), 'GSTR-3B is due tomorrow');

  const mail = deadlineReminderEmail(row, { name: 'Ravi' }, now);
  assert.ok(mail.subject.includes('due on'), mail.subject);
  assert.ok(mail.text.includes('Ravi'));
  assert.ok(mail.text.includes('October 2026'));
  assert.ok(/27[^0-9]+2026/.test(mail.text), `the due date reads clearly: ${mail.text}`);
});

test('escalation waits the configured number of days and clamps the setting', () => {
  const now = new Date('2026-10-26T12:00:00Z');
  assert.equal(normalizeEscalationDays(5), 5);
  assert.equal(normalizeEscalationDays(-2), 0, 'immediate escalation is allowed');
  assert.equal(normalizeEscalationDays(500), 90, 'the setting is capped');
  assert.equal(normalizeEscalationDays('soon'), DEFAULT_ESCALATION_DAYS, 'junk falls back to the default');
  assert.equal(escalationCutoff(now, 3).toISOString().slice(0, 10), '2026-10-23');
  assert.equal(escalationCutoff(now, 0).toISOString(), now.toISOString(), 'zero days escalates right away');
  const twoDaysLate = new Date('2026-10-24T00:00:00Z');
  assert.equal(twoDaysLate >= escalationCutoff(now, 3), true, 'still inside the grace period');
  assert.equal(twoDaysLate >= escalationCutoff(now, 1), false, 'past a one-day threshold');
});

test('escalation messages say what is late and by how much', () => {
  const now = new Date('2026-10-26T12:00:00Z');
  assert.equal(
    escalationMessage({ kind: 'deadline', row: { ruleName: 'GSTR-3B', periodLabel: 'October 2026', dueAt: '2026-10-20T00:00:00Z' }, now }),
    'Overdue deadline: GSTR-3B (October 2026) · 6 days late',
  );
  assert.equal(
    escalationMessage({ kind: 'deadline', row: { ruleName: 'GSTR-3B', periodLabel: '', dueAt: '2026-10-26T00:00:00Z' }, now }),
    'Overdue deadline: GSTR-3B · today',
  );
  assert.equal(
    escalationMessage({ kind: 'task', row: { title: 'Send engagement letter', dueAt: '2026-10-25T12:00:00Z' }, now }),
    'Overdue task: Send engagement letter · 1 day late',
  );
});

test('automated WhatsApp needs an opt-in and a phone number', () => {
  assert.equal(consentBlockReason({ phone: '9999999999', whatsappConsent: { status: 'opted_in' } }), null, 'opted in may be messaged');
  assert.equal(consentBlockReason({ phone: '9999999999', whatsappConsent: { status: 'opted_out' } }), 'no-consent');
  assert.equal(consentBlockReason({ phone: '9999999999', whatsappConsent: { status: 'unknown' } }), null, 'default opt in allows unknown');
  assert.equal(consentBlockReason({ phone: '9999999999' }), null, 'clients saved without consent record are allowed by default');
  assert.equal(consentBlockReason({ phone: '', whatsappConsent: { status: 'opted_in' } }), 'no-phone');
  assert.equal(consentBlockReason({ whatsappConsent: { status: 'opted_in' } }), 'no-phone');
});

test('consent input is validated and recorded with its source', () => {
  const optedOut = normalizeConsentInput({ status: 'opted_out', note: '  said stop on the call  ' });
  assert.equal(optedOut.ok, true);
  assert.equal(optedOut.consent.note, 'said stop on the call');
  assert.equal(optedOut.consent.source, 'manual');

  const optedIn = normalizeConsentInput({ status: 'OPTED_IN', note: 'x'.repeat(400), source: 'import' });
  assert.equal(optedIn.ok, true);
  assert.equal(optedIn.consent.status, 'opted_in', 'case is ignored');
  assert.equal(optedIn.consent.note.length, 200, 'the note is capped');
  assert.equal(optedIn.consent.source, 'import');

  assert.equal(normalizeConsentInput({ status: 'maybe' }).ok, false);
  assert.equal(normalizeConsentInput({}).ok, false);
});

test('every automated message purpose has a template slot', () => {
  for (const key of ['docReminder', 'docConfirmation', 'payment', 'deadlineAlert']) {
    const slot = CA_DEFAULT_TEMPLATES[key];
    assert.ok(slot, `${key} has a template slot`);
    assert.equal(typeof slot.name, 'string');
    assert.equal(slot.language, 'en');
  }
});

test('WhatsApp fallback emails are recorded and deduplicated', async () => {
  const result = { emailsSent: 0, emailFallbacks: 0, emailFallbackFailed: 0, duplicates: 0 };
  const key = { workflow: 'wf', client: 'client', slot: 1, actionIndex: 0, channel: 'email' };
  const sent = [];
  const logged = [];
  const delivered = new Set();
  const deps = {
    workflow: { name: 'Missing documents' },
    client: { name: 'Asha', email: 'asha@example.com' },
    action: { message: 'Hello {client}, please send the documents.' },
    key,
    result,
    hasDelivery: async (candidate) => delivered.has(candidate.channel),
    recordDelivery: async (candidate) => delivered.add(candidate.channel),
    sendEmail: async (message) => { sent.push(message); return { sent: true }; },
    logDelivery: async (message) => logged.push(message),
  };

  assert.equal(await deliverCaEmailFallback(deps), true);
  assert.deepEqual(sent[0], {
    to: 'asha@example.com',
    subject: 'WhatsApp follow-up: Missing documents',
    text: 'Hello Asha, please send the documents.',
  });
  assert.equal(logged.length, 1);
  assert.equal(result.emailFallbacks, 1);
  assert.equal(result.emailsSent, 1);

  assert.equal(await deliverCaEmailFallback(deps), true);
  assert.equal(sent.length, 1, 'a replay does not send a second email');
  assert.equal(result.duplicates, 1);
});

test('WhatsApp fallback reports missing email or unavailable email service', async () => {
  const result = { emailsSent: 0, emailFallbacks: 0, emailFallbackFailed: 0, duplicates: 0 };
  const deps = {
    workflow: { name: 'Follow up' },
    client: { name: 'Asha', email: '' },
    action: {},
    key: { channel: 'email' },
    result,
    hasDelivery: async () => false,
    recordDelivery: async () => {},
    sendEmail: async () => ({ skipped: 'email-not-configured' }),
    logDelivery: async () => {},
  };
  assert.equal(await deliverCaEmailFallback(deps), false);
  deps.client.email = 'asha@example.com';
  assert.equal(await deliverCaEmailFallback(deps), false);
  assert.equal(result.emailFallbackFailed, 2);
});

test('notification preferences validate event channels and default to in-app', () => {
  const parsed = normalizeNotificationEvents([
    { type: 'task.due', inApp: false, email: true },
    { type: 'client.assign', inApp: true, email: false },
  ]);
  assert.equal(parsed.ok, true);
  assert.deepEqual(channelsForNotification(parsed.events, 'task.due'), { inApp: false, email: true, push: false });
  assert.deepEqual(channelsForNotification(parsed.events, 'workflow'), { inApp: true, email: false, push: false });
  assert.equal(normalizeNotificationEvents([{ type: 'unknown', inApp: true, email: false }]).ok, false);
  assert.equal(normalizeNotificationEvents([{ type: 'task.due', inApp: true, email: 'yes' }]).ok, false);
});

test('CA web push requires stable VAPID and vault keys and only trusts browser push services', () => {
  assert.equal(isCaWebPushEnabled({ CA_VAPID_PUBLIC_KEY: 'public', CA_VAPID_PRIVATE_KEY: 'private', VAULT_SECRET: 'secret' }), true);
  assert.equal(isCaWebPushEnabled({ CA_VAPID_PUBLIC_KEY: 'public', CA_VAPID_PRIVATE_KEY: 'private' }), false);
  assert.equal(isTrustedPushEndpoint('https://fcm.googleapis.com/fcm/send/token'), true);
  assert.equal(isTrustedPushEndpoint('https://updates.push.services.mozilla.com/wpush/v2/token'), true);
  assert.equal(isTrustedPushEndpoint('https://localhost/push'), false);
  assert.equal(isTrustedPushEndpoint('https://example.com/push'), false);
});
