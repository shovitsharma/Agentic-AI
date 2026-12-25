import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EXECUTION_STATUSES,
  channelAttemptState,
  computeStaggerMs,
  eventCompletion,
  goalSatisfied,
  isExecutionTerminal,
  nextChannel,
  nextCycleEligibleAt,
  nextExecutionAfterAction,
  nextExecutionAfterRound,
  normalizeOperationInput,
  normalizeOperationUpdate,
} from '../services/caOperations.js';

const clientId = '65f000000000000000000001';
const invoiceId = '65f000000000000000000002';

const documentInput = (overrides = {}) => ({
  goal: { kind: 'document_collection', client: clientId, documentType: 'GST_CERTIFICATE', completionRule: 'received' },
  channels: [{ kind: 'voice' }, { kind: 'whatsapp', templateName: 'doc_reminder', templateLanguage: 'en' }],
  schedule: { intervalMinutes: 3 * 24 * 60, maxDurationDays: 30 },
  ...overrides,
});

test('operation input rejects unsupported goals and missing resources', () => {
  assert.equal(normalizeOperationInput({ goal: { kind: 'file_tax_return', client: clientId } }).ok, false);
  assert.match(normalizeOperationInput({ goal: { kind: 'document_collection', documentType: 'PAN_CARD' } }).error, /client/i);
  assert.match(normalizeOperationInput(documentInput({ goal: { kind: 'document_collection', client: clientId } })).error, /document/i);
  assert.match(normalizeOperationInput({ goal: { kind: 'invoice_follow_up', client: clientId }, channels: [{ kind: 'voice' }] }).error, /invoice/i);
});

test('operation input rejects duplicate or unknown channels', () => {
  assert.match(normalizeOperationInput(documentInput({ channels: [{ kind: 'voice' }, { kind: 'voice' }] })).error, /only once/i);
  assert.match(normalizeOperationInput(documentInput({ channels: [{ kind: 'sms' }] })).error, /unsupported/i);
  assert.match(normalizeOperationInput(documentInput({ channels: [] })).error, /one to three/i);
});

test('operation input applies workspace defaults and clamps limits', () => {
  const parsed = normalizeOperationInput(
    { goal: { kind: 'document_collection', client: clientId, documentType: 'PAN_CARD' }, channels: [{ kind: 'whatsapp' }], schedule: { intervalMinutes: 1 } },
    { minIntervalMinutes: 1440, maxAttempts: { whatsapp: 7 }, maxDurationDays: 45, completionRule: 'verified', escalationAfterAttempts: 2 },
  );
  assert.equal(parsed.ok, true);
  assert.equal(parsed.operation.schedule.intervalMinutes, 15);
  assert.equal(parsed.operation.schedule.maxDurationDays, 45);
  assert.equal(parsed.operation.attemptCaps.whatsapp, 7);
  assert.equal(parsed.operation.goal.completionRule, 'verified');
  assert.equal(parsed.operation.escalation.afterAttempts, 2);
});

test('operation input requires a valid business-hours window', () => {
  assert.match(normalizeOperationInput(documentInput({ schedule: { businessStart: '19:00', businessEnd: '10:00' } })).error, /business-hours/i);
});

test('document goals complete on receipt or verification as configured', () => {
  const client = { receivedDocs: [{ docType: 'GST_CERTIFICATE', status: 'received' }] };
  assert.equal(goalSatisfied({ operation: { goal: { kind: 'document_collection', documentType: 'GST_CERTIFICATE', completionRule: 'received' } }, client }), true);
  assert.equal(goalSatisfied({ operation: { goal: { kind: 'document_collection', documentType: 'GST_CERTIFICATE', completionRule: 'verified' } }, client }), false);
  client.receivedDocs[0].status = 'verified';
  assert.equal(goalSatisfied({ operation: { goal: { kind: 'document_collection', documentType: 'GST_CERTIFICATE', completionRule: 'verified' } }, client }), true);
  assert.equal(goalSatisfied({ operation: { goal: { kind: 'document_collection', documentType: 'PAN_CARD', completionRule: 'received' } }, client }), false);
});

test('invoice goals complete only on trusted paid or cancelled state', () => {
  const operation = { goal: { kind: 'invoice_follow_up', invoice: invoiceId, completionRule: 'paid' } };
  assert.equal(goalSatisfied({ operation, invoice: { status: 'sent', totalPaise: 1000, paidPaise: 0 } }), false);
  assert.equal(goalSatisfied({ operation, invoice: { status: 'partially_paid', totalPaise: 1000, paidPaise: 400 } }), false);
  assert.equal(goalSatisfied({ operation, invoice: { status: 'paid', totalPaise: 1000, paidPaise: 1000 } }), true);
  assert.equal(goalSatisfied({ operation, invoice: { status: 'cancelled', totalPaise: 1000, paidPaise: 0 } }), true);
});

test('document events stop only the matching operation rule', () => {
  const received = { goal: { kind: 'document_collection', documentType: 'GST_CERTIFICATE', completionRule: 'received' } };
  const verified = { goal: { kind: 'document_collection', documentType: 'GST_CERTIFICATE', completionRule: 'verified' } };
  assert.equal(eventCompletion({ operation: received, eventType: 'document.received', payload: { docType: 'GST_CERTIFICATE' } }).status, 'completed');
  assert.equal(eventCompletion({ operation: verified, eventType: 'document.received', payload: { docType: 'GST_CERTIFICATE' } }), null);
  assert.equal(eventCompletion({ operation: verified, eventType: 'document.verified', payload: { docType: 'GST_CERTIFICATE' } }).status, 'completed');
  assert.equal(eventCompletion({ operation: received, eventType: 'document.received', payload: { docType: 'PAN_CARD' } }), null);
  const now = new Date('2026-01-01T10:00:00Z');
  const rejected = eventCompletion({ operation: received, eventType: 'document.rejected', payload: { docType: 'GST_CERTIFICATE', reason: 'blurry image' }, now });
  assert.equal(rejected.status, 'waiting');
  assert.equal(rejected.reason, 'Document rejected; awaiting resubmission');
  assert.equal(rejected.nextActionIndex, 0);
  assert.equal(rejected.nextEligibleAt.toISOString(), now.toISOString());
  assert.equal(rejected.rejectionReason, 'blurry image');
  // A rejection for a document the operation does not owe produces no outcome.
  assert.equal(eventCompletion({ operation: received, eventType: 'document.rejected', payload: { docType: 'PAN_CARD' } }), null);
  // Rejection never completes under either completion rule; it resets to waiting.
  const rejectedVerified = eventCompletion({ operation: verified, eventType: 'document.rejected', payload: { docType: 'GST_CERTIFICATE' } });
  assert.equal(rejectedVerified.status, 'waiting');
  assert.equal(rejectedVerified.nextActionIndex, 0);

  // Document rejection resets even an already completed execution
  const completedExec = { status: 'completed', documents: ['GST_CERTIFICATE'], completedAt: new Date() };
  const rejectedCompleted = eventCompletion({ operation: received, execution: completedExec, eventType: 'document.rejected', payload: { docType: 'GST_CERTIFICATE', reason: 'Invalid signature' }, now });
  assert.equal(rejectedCompleted.status, 'waiting');
  assert.equal(rejectedCompleted.nextActionIndex, 0);
  assert.equal(rejectedCompleted.rejectionReason, 'Invalid signature');
});

test('payment, dispute, opt-out and stop events are handled conservatively', () => {
  const invoice = { goal: { kind: 'invoice_follow_up', invoice: invoiceId } };
  assert.equal(eventCompletion({ operation: invoice, eventType: 'invoice.payment_recorded', payload: { invoiceId, invoiceStatus: 'paid' } }).status, 'completed');
  assert.equal(eventCompletion({ operation: invoice, eventType: 'invoice.payment_recorded', payload: { invoiceId: 'other', invoiceStatus: 'paid' } }), null);
  assert.equal(eventCompletion({ operation: invoice, eventType: 'invoice.payment_recorded', payload: { invoiceId, invoiceStatus: 'sent' } }), null);
  assert.equal(eventCompletion({ operation: invoice, eventType: 'invoice.disputed', payload: {} }).status, 'disputed');
  assert.equal(eventCompletion({ operation: invoice, eventType: 'client.message_received', payload: { intent: 'payment_claim' } }).status, 'disputed');
  assert.equal(eventCompletion({ operation: invoice, eventType: 'client.message_received', payload: { intent: 'stop' } }).status, 'cancelled');
  assert.equal(eventCompletion({ operation: invoice, eventType: 'client.opted_out', payload: {} }).status, 'cancelled');
});

test('action sequence advances, cycles and reschedules', () => {
  const operation = { channels: [{ kind: 'voice' }, { kind: 'whatsapp' }], schedule: { intervalMinutes: 60 } };
  const now = new Date('2026-01-01T10:00:00Z');
  assert.equal(nextChannel(operation, { nextActionIndex: 0 }).kind, 'voice');
  const first = nextExecutionAfterAction({ operation, execution: { nextActionIndex: 0, cycle: 0 }, now });
  assert.equal(first.nextActionIndex, 1);
  assert.equal(first.cycle, 0);
  assert.equal(first.status, 'waiting');
  assert.equal(first.nextEligibleAt.toISOString(), '2026-01-01T11:00:00.000Z');
  const last = nextExecutionAfterAction({ operation, execution: { nextActionIndex: 1, cycle: 0 }, now });
  assert.equal(last.nextActionIndex, 0);
  assert.equal(last.cycle, 1);
  assert.equal(nextExecutionAfterAction({ operation, execution: { nextActionIndex: 0, cycle: 0 }, now, sent: false }).status, 'blocked');

  const round = nextExecutionAfterRound({ operation, execution: { cycle: 2 }, now });
  assert.equal(round.cycle, 3);
  assert.equal(round.nextActionIndex, 0);
  assert.equal(round.status, 'waiting');
  assert.equal(round.nextEligibleAt.toISOString(), '2026-01-01T11:00:00.000Z');
});

test('terminal execution statuses are recognised', () => {
  for (const status of ['completed', 'exhausted', 'cancelled', 'failed']) assert.equal(isExecutionTerminal(status), true);
  for (const status of EXECUTION_STATUSES.filter((value) => !['completed', 'exhausted', 'cancelled', 'failed'].includes(value))) assert.equal(isExecutionTerminal(status), false);
});

test('group operations require an audience and documents', () => {
  const group = normalizeOperationInput({
    goal: { kind: 'document_collection', mode: 'group', service: 'GST', allPendingDocs: true },
    channels: [{ kind: 'whatsapp', templateName: 'doc_reminder' }],
  });
  assert.equal(group.ok, true);
  assert.equal(group.operation.goal.mode, 'group');
  assert.equal(group.operation.goal.service, 'GST');
  assert.equal(group.operation.goal.client, null);
  assert.equal(group.operation.goal.allPendingDocs, true);

  assert.match(normalizeOperationInput({ goal: { kind: 'document_collection', mode: 'group' }, channels: [{ kind: 'whatsapp' }] }).error, /service/i);
  assert.match(normalizeOperationInput({ goal: { kind: 'document_collection', mode: 'group', service: 'GST' }, channels: [{ kind: 'whatsapp' }] }).error, /documents/i);
  assert.match(normalizeOperationInput({ goal: { kind: 'invoice_follow_up', mode: 'group', service: 'GST' }, channels: [{ kind: 'whatsapp' }] }).error, /one client/i);
});

test('operation update validates fields and rejects stopped operations', () => {
  const activeOp = {
    status: 'active',
    goal: { kind: 'document_collection', mode: 'group', service: 'GST', documents: ['PAN_CARD'], completionRule: 'received' },
    channels: [{ kind: 'whatsapp', templateName: 'doc_reminder' }],
    schedule: { intervalMinutes: 1440, maxDurationDays: 30, businessStart: '10:00', businessEnd: '19:00' },
  };

  // Cannot edit stopped or failed operation
  assert.equal(normalizeOperationUpdate({ name: 'New Name' }, { status: 'stopped' }).ok, false);
  assert.equal(normalizeOperationUpdate({ name: 'New Name' }, { status: 'failed' }).ok, false);

  // Rejects empty name
  assert.match(normalizeOperationUpdate({ name: '   ' }, activeOp).error, /empty/i);

  // Updates name and instruction
  const nameUpdate = normalizeOperationUpdate({ name: 'Updated Campaign', instruction: 'Call and WhatsApp' }, activeOp);
  assert.equal(nameUpdate.ok, true);
  assert.equal(nameUpdate.updates.name, 'Updated Campaign');
  assert.equal(nameUpdate.updates.instruction, 'Call and WhatsApp');

  // Updates channels and verifies sequence
  const chUpdate = normalizeOperationUpdate({ channels: [{ kind: 'voice' }, { kind: 'whatsapp', templateName: 'new_template' }] }, activeOp);
  assert.equal(chUpdate.ok, true);
  assert.equal(chUpdate.updates.channels.length, 2);
  assert.equal(chUpdate.updates.channels[1].templateName, 'new_template');

  // Rejects duplicate channels in update
  assert.match(normalizeOperationUpdate({ channels: [{ kind: 'whatsapp' }, { kind: 'whatsapp' }] }, activeOp).error, /only once/i);

  // Updates schedule and attempt caps
  const schedUpdate = normalizeOperationUpdate({
    schedule: { intervalMinutes: 720, maxDurationDays: 60, businessStart: '09:00', businessEnd: '18:00' },
    attemptCaps: { voice: 5, whatsapp: 4 },
  }, activeOp);
  assert.equal(schedUpdate.ok, true);
  assert.equal(schedUpdate.updates['schedule.intervalMinutes'], 720);
  assert.equal(schedUpdate.updates['schedule.maxDurationDays'], 60);
  assert.equal(schedUpdate.updates['schedule.businessStart'], '09:00');
  assert.equal(schedUpdate.updates['schedule.businessEnd'], '18:00');
  assert.equal(schedUpdate.updates['attemptCaps.voice'], 5);
  assert.equal(schedUpdate.updates['attemptCaps.whatsapp'], 4);

  // Updates completion rule and documents
  const goalUpdate = normalizeOperationUpdate({
    goal: { completionRule: 'verified', documents: ['PAN_CARD', 'AADHAAR'] },
  }, activeOp);
  assert.equal(goalUpdate.ok, true);
  assert.equal(goalUpdate.updates['goal.completionRule'], 'verified');
  assert.deepEqual(goalUpdate.updates['goal.documents'], ['PAN_CARD', 'AADHAAR']);
});

test('group document goals complete only when every snapshot document is received', () => {
  const operation = { goal: { kind: 'document_collection', completionRule: 'received', mode: 'group' } };
  const execution = { documents: ['PAN_CARD', 'BANK_STATEMENT'] };
  assert.equal(goalSatisfied({ operation, client: { receivedDocs: [{ docType: 'PAN_CARD', status: 'received' }] }, execution }), false);
  assert.equal(goalSatisfied({ operation, client: { receivedDocs: [{ docType: 'PAN_CARD', status: 'received' }, { docType: 'BANK_STATEMENT', status: 'verified' }] }, execution }), true);
});

test('group document events wait for the remaining documents', () => {
  const operation = { goal: { kind: 'document_collection', completionRule: 'received' } };
  const execution = { documents: ['PAN_CARD', 'BANK_STATEMENT'] };
  const received = eventCompletion({ operation, eventType: 'document.received', payload: { docType: 'PAN_CARD' }, execution });
  assert.equal(received.status, 'completed');
  assert.equal(received.needsSatisfiedCheck, true);
  assert.equal(eventCompletion({ operation, eventType: 'document.received', payload: { docType: 'GST_CERTIFICATE' }, execution }), null);
});

test('cycles stay aligned to the activation anchor and recover missed cycles', () => {
  const anchor = new Date('2026-01-01T10:00:00Z');
  const slot = 5000;
  assert.equal(nextCycleEligibleAt({ now: new Date('2026-01-01T10:30:00Z'), intervalMinutes: 60, slotOffsetMs: slot, anchor }).toISOString(), '2026-01-01T11:00:05.000Z');
  // A worker that wakes up after several missed cycles jumps to the next one instead of drifting.
  assert.equal(nextCycleEligibleAt({ now: new Date('2026-01-01T12:30:00Z'), intervalMinutes: 60, slotOffsetMs: slot, anchor }).toISOString(), '2026-01-01T13:00:05.000Z');
  // Without an anchor the next cycle is one interval from now.
  assert.equal(nextCycleEligibleAt({ now: new Date('2026-01-01T10:00:00Z'), intervalMinutes: 60, slotOffsetMs: 0 }).toISOString(), '2026-01-01T11:00:00.000Z');
});

test('attempt caps count consecutive failures and reset on success', () => {
  assert.deepEqual(channelAttemptState({ failures: 0, cap: 3 }), { failures: 0, cap: 3, exhausted: false, remaining: 3 });
  assert.equal(channelAttemptState({ failures: 3, cap: 3 }).exhausted, true);
  assert.equal(channelAttemptState({ failures: 2, cap: 3 }).remaining, 1);
});

test('stagger stays inside one minute and spreads the audience', () => {
  assert.equal(computeStaggerMs({ intervalMinutes: 15, count: 1 }), 0);
  const spacing = computeStaggerMs({ intervalMinutes: 60, count: 200 });
  assert.ok(spacing >= 250 && spacing <= 20_000);
  assert.ok(spacing * 199 <= 60_000);
});
