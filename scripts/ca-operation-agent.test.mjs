import './_local-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { runAgentTurn, routeSingleOperationQuestion } from '../services/caOperationAgent.js';

const ownerId = '65f000000000000000000001';
const clientId = '65f000000000000000000011';
const agentId = '65f000000000000000000013';

const mockPlannerContext = {
  clients: [{ _id: clientId, name: 'Acme Traders', requiredDocs: ['GST_CERTIFICATE'] }],
  invoices: [],
  settings: {
    voiceAgentId: agentId,
    templates: { docReminder: { name: 'doc_reminder', language: 'en' } },
    timezone: 'Asia/Kolkata',
    businessStart: '10:00',
    businessEnd: '19:00',
    operationDefaults: {},
  },
  agents: [{ _id: agentId, name: 'Reminder agent' }],
  docTypes: ['GST_CERTIFICATE'],
  customDocTypes: [],
};

test('runAgentTurn returns a valid assistant message structure', async () => {
  const result = await runAgentTurn({
    owner: ownerId,
    branchId: null,
    clientId,
    messages: [],
    instruction: 'Hello, what can you do?',
    plannerContext: mockPlannerContext,
  });

  assert.equal(result.role, 'assistant');
  assert.equal(typeof result.content, 'string');
  assert.ok(result.content.length > 0);
  assert.ok(['text', 'plan_proposal', 'operation_status', 'operation_history', 'action_confirm'].includes(result.type));
});

test('runAgentTurn tolerates null or empty plannerContext without crashing', async () => {
  const result = await runAgentTurn({
    owner: ownerId,
    branchId: null,
    clientId: null,
    messages: [],
    instruction: 'Check status of operations',
    plannerContext: null,
  });

  assert.equal(result.role, 'assistant');
  assert.equal(typeof result.content, 'string');
});

test('a question containing an operation ID is answered about that one operation only', () => {
  const id = '6ae315007eba2a4b14a25810';
  const routed = routeSingleOperationQuestion({
    instruction: `give status of this operation ${id}`,
    tool: 'get_operations_status',
    toolArgs: {},
  });
  assert.equal(routed.tool, 'get_operation_history');
  assert.equal(routed.toolArgs.operationId, id);
});

test('a status question the model matched to one operation is narrowed to that operation', () => {
  const id = '6ae315007eba2a4b14a25810';
  const routed = routeSingleOperationQuestion({
    instruction: 'status of the GST certificate collection for DevMama',
    tool: 'get_operations_status',
    toolArgs: { operationId: id },
  });
  assert.equal(routed.tool, 'get_operation_history');
  assert.equal(routed.toolArgs.operationId, id);
});

test('asking about all operations, or controlling one, is not rerouted', () => {
  const all = routeSingleOperationQuestion({
    instruction: 'show all active operations',
    tool: 'get_operations_status',
    toolArgs: {},
  });
  assert.equal(all.tool, 'get_operations_status');

  const stop = routeSingleOperationQuestion({
    instruction: 'stop operation 6ae315007eba2a4b14a25810',
    tool: 'control_operation',
    toolArgs: { action: 'stop' },
  });
  assert.equal(stop.tool, 'control_operation');
});
