import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPlannerPrompt, parsePlannerOutput, planCaOperation, resolvePlannerProposal } from '../services/caOperationPlanner.js';

const clientId = '65f000000000000000000011';
const invoiceId = '65f000000000000000000012';
const agentId = '65f000000000000000000013';

const context = {
  clients: [{ _id: clientId, name: 'Acme Traders', requiredDocs: ['GST_CERTIFICATE', 'PAN_CARD'] }],
  invoices: [{ _id: invoiceId, client: clientId, invoiceNumber: 'INV/2026/18', status: 'sent', dueAt: new Date('2026-11-10T00:00:00Z'), totalPaise: 100000, paidPaise: 0 }],
  settings: {
    voiceAgentId: agentId,
    templates: { docReminder: { name: 'doc_reminder', language: 'en' } },
    timezone: 'Asia/Kolkata',
    businessStart: '10:00',
    businessEnd: '19:00',
    operationDefaults: {},
  },
  agents: [{ _id: agentId, name: 'Reminder agent' }],
  docTypes: ['GST_CERTIFICATE', 'PAN_CARD'],
  customDocTypes: [],
};

const documentProposal = (overrides = {}) => ({
  goalKind: 'document_collection',
  clientName: 'Acme Traders',
  documentType: 'GST Certificate',
  channels: ['voice', 'whatsapp'],
  cadenceDays: 3,
  completionRule: 'received',
  maxDurationDays: 30,
  planName: 'Collect GST certificate',
  explanation: 'Call first, then WhatsApp every three days.',
  questions: [],
  ...overrides,
});

test('planner output tolerates code fences and stray prose', () => {
  const parsed = parsePlannerOutput('Here is the plan:\n```json\n{"goalKind":"document_collection"}\n```');
  assert.equal(parsed.goalKind, 'document_collection');
  assert.equal(parsePlannerOutput('not json'), null);
});

test('planner prompt lists only names and never client contact details', () => {
  const prompt = buildPlannerPrompt(context, 'Get the GST certificate from Acme');
  assert.match(prompt, /Acme Traders/);
  assert.match(prompt, /INV\/2026\/18/);
  assert.match(prompt, /Get the GST certificate from Acme/);
  assert.match(prompt, /untrusted data/);
  assert.doesNotMatch(prompt, /@/);
});

test('resolves a document plan inside the authorized workspace', () => {
  const result = resolvePlannerProposal({ proposal: documentProposal(), context, instruction: 'Get the GST certificate from Acme' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.unresolved, []);
  assert.equal(result.proposal.goal.kind, 'document_collection');
  assert.equal(result.proposal.goal.client, clientId);
  assert.equal(result.proposal.goal.documentType, 'GST_CERTIFICATE');
  assert.equal(result.proposal.goal.completionRule, 'received');
  assert.equal(result.proposal.schedule.intervalMinutes, 3 * 24 * 60);
  assert.equal(result.proposal.channels[0].voiceAgentId, agentId);
  assert.equal(result.proposal.channels[1].templateName, 'doc_reminder');
});

test('resolves an invoice plan and forces the paid completion rule', () => {
  const result = resolvePlannerProposal({
    proposal: { goalKind: 'invoice_follow_up', clientName: 'Acme Traders', invoiceNumber: 'INV/2026/18', channels: ['whatsapp'], cadenceDays: 2, completionRule: 'received' },
    context,
  });
  assert.equal(result.ok, true);
  assert.equal(result.proposal.goal.invoice, invoiceId);
  assert.equal(result.proposal.goal.completionRule, 'paid');
  assert.equal(result.proposal.schedule.intervalMinutes, 2 * 24 * 60);
});

test('ambiguous or unknown clients are not guessed', () => {
  const ambiguous = resolvePlannerProposal({
    proposal: documentProposal({ clientName: 'Acme' }),
    context,
  });
  assert.equal(ambiguous.ok, false);
  assert.match(ambiguous.unresolved.join(' '), /No client named/i);

  const duplicated = resolvePlannerProposal({
    proposal: documentProposal({ clientName: 'Acme Traders' }),
    context: { ...context, clients: [...context.clients, { ...context.clients[0], _id: '65f000000000000000000099' }] },
  });
  assert.equal(duplicated.ok, false);
  assert.match(duplicated.unresolved.join(' '), /More than one client/i);
});

test('documents outside the client checklist are rejected', () => {
  const result = resolvePlannerProposal({ proposal: documentProposal({ documentType: 'BANK_STATEMENT' }), context });
  assert.equal(result.ok, false);
  assert.match(result.unresolved.join(' '), /not a supported document/i);
});

test('invoice numbers must belong to the selected client', () => {
  const result = resolvePlannerProposal({
    proposal: { goalKind: 'invoice_follow_up', clientName: 'Acme Traders', invoiceNumber: 'INV/OTHER/1', channels: ['whatsapp'] },
    context,
  });
  assert.equal(result.ok, false);
  assert.match(result.unresolved.join(' '), /No open invoice/i);
});

test('voice is blocked when the workspace has no approved agent', () => {
  const result = resolvePlannerProposal({
    proposal: documentProposal({ channels: ['voice'] }),
    context: { ...context, agents: [], settings: { ...context.settings, voiceAgentId: null } },
  });
  assert.equal(result.ok, false);
  assert.match(result.unresolved.join(' '), /voice agent/i);
});

test('unsupported goals stay unresolved, and a request naming no channel uses WhatsApp plus a phone call', () => {
  const unsupported = resolvePlannerProposal({ proposal: { goalKind: 'file_tax_return', clientName: 'Acme Traders' }, context });
  assert.equal(unsupported.ok, false);
  assert.match(unsupported.unresolved.join(' '), /not a document collection or invoice/i);

  // Staff are no longer asked to pick channels: the workspace defaults apply.
  const noChannels = resolvePlannerProposal({ proposal: documentProposal({ channels: [] }), context });
  assert.equal(noChannels.ok, true);
  assert.deepEqual(noChannels.proposal.channels.map((channel) => channel.kind), ['whatsapp', 'voice']);
});

test('end-to-end planner path parses and resolves model output', async () => {
  const result = await planCaOperation({
    instruction: 'Collect the GST certificate from Acme',
    context,
    generate: async () => `\`\`\`json\n${JSON.stringify(documentProposal())}\n\`\`\``,
  });
  assert.equal(result.ok, true);
  assert.equal(result.proposal.goal.client, clientId);
  assert.equal(result.proposal.instruction, 'Collect the GST certificate from Acme');
});

test('model questions are surfaced to staff before activation', () => {
  const result = resolvePlannerProposal({
    proposal: documentProposal({ questions: ['Which invoice should be chased?'] }),
    context,
  });
  assert.equal(result.ok, false);
  assert.ok(result.unresolved.includes('Which invoice should be chased?'));
});

test('service audience resolves every client on that service', () => {
  const multi = {
    ...context,
    clients: [
      { _id: clientId, name: 'Acme Traders', services: ['GST Registration'], requiredDocs: ['PAN_CARD'] },
      { _id: '65f000000000000000000021', name: 'Beta Store', services: ['GST Return'], requiredDocs: ['GST_CERTIFICATE'] },
      { _id: '65f000000000000000000022', name: 'Gamma Ltd', services: ['ITR Filing'], requiredDocs: ['PAN_CARD'] },
    ],
  };
  const result = resolvePlannerProposal({
    proposal: { goalKind: 'document_collection', audience: { mode: 'service', serviceName: 'GST' }, allPendingDocs: true, channels: ['whatsapp'] },
    context: multi,
  });
  assert.equal(result.ok, true);
  assert.equal(result.proposal.goal.mode, 'group');
  assert.equal(result.proposal.goal.clients.length, 2);
  assert.equal(result.proposal.goal.allPendingDocs, true);
  assert.equal(result.audienceSummary.clientCount, 2);
});

test('service audience with no matches stays unresolved', () => {
  const result = resolvePlannerProposal({
    proposal: { goalKind: 'document_collection', audience: { mode: 'service', serviceName: 'Payroll' }, allPendingDocs: true, channels: ['whatsapp'] },
    context: { ...context, clients: [{ ...context.clients[0], services: ['GST Registration'] }] },
  });
  assert.equal(result.ok, false);
  assert.match(result.unresolved.join(' '), /No clients/i);
});

test('configured service stays resolvable when the prompt sample misses its clients', () => {
  const result = resolvePlannerProposal({
    proposal: { goalKind: 'document_collection', audience: { mode: 'service', serviceName: 'GST' }, allPendingDocs: true, channels: ['whatsapp'] },
    context: {
      ...context,
      clients: [{ ...context.clients[0], services: ['ITR Filing'] }],
      settings: { ...context.settings, serviceTypes: [{ name: 'GST Registration' }, { name: 'ITR Filing' }] },
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.proposal.goal.mode, 'group');
  assert.equal(result.proposal.goal.service, 'GST');
  assert.equal(result.proposal.goal.clients.length, 0);
});

test('restricts proposal strictly to target client when targetClientId is specified', () => {
  const result = resolvePlannerProposal({
    proposal: {
      goalKind: 'document_collection',
      audience: { mode: 'service', serviceName: 'GST' },
      allPendingDocs: true,
      channels: ['whatsapp'],
      planName: 'Collect documents',
    },
    context,
    instruction: 'Collect all documents from everyone on GST',
    targetClientId: clientId,
  });
  assert.equal(result.ok, true);
  assert.equal(result.proposal.goal.mode, 'single');
  assert.equal(result.proposal.goal.client, clientId);
  assert.equal(result.proposal.goal.documentType, 'GST_CERTIFICATE');
});
