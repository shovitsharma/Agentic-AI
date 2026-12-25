import test from 'node:test';
import assert from 'node:assert/strict';
import whatsappWorkspace, { requireWhatsAppRoles } from '../middleware/whatsappWorkspace.js';

const run = (user, method = 'GET') => {
  const request = { user, method };
  let nextCalled = false;
  whatsappWorkspace(request, {}, () => { nextCalled = true; });
  return { request, nextCalled };
};

test('workspace owner receives owner access without an explicit role', () => {
  const result = run({ _id: 'owner-id', workspaceId: null, whatsappRole: 'agent' });
  assert.equal(result.nextCalled, true);
  assert.equal(result.request.workspaceId, 'owner-id');
  assert.equal(result.request.whatsappRole, 'owner');
});

test('legacy member documents with owner defaults are treated as agents', () => {
  const result = run({ _id: 'member-id', workspaceId: 'owner-id', whatsappRole: 'owner' });
  assert.equal(result.nextCalled, true);
  assert.equal(result.request.workspaceId, 'owner-id');
  assert.equal(result.request.whatsappRole, 'agent');
});

test('read-only members cannot mutate WhatsApp resources', () => {
  assert.throws(() => run({ _id: 'member-id', workspaceId: 'owner-id', whatsappRole: 'read_only' }, 'POST'), /read-only/);
});

test('role middleware rejects disallowed actions', () => {
  assert.throws(() => requireWhatsAppRoles('owner')({ whatsappRole: 'agent' }, {}, () => {}), /administrator access/);
  assert.doesNotThrow(() => requireWhatsAppRoles('owner', 'agent')({ whatsappRole: 'agent' }, {}, () => {}));
});
