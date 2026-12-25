import test from 'node:test';
import assert from 'node:assert/strict';
import { pickWebsiteRule } from '../services/whatsappAutoReplyService.js';
import webhookRouter from '../routes/whatsappWebhook.js';

// Keyword-matching contract for website auto-replies (longest match wins,
// case-insensitive), plus the public ingress route staying mounted.
// No Mongo/Redis needed.

const rule = (requirement, extra = {}) => ({
  _id: requirement,
  triggerCondition: { requirement, ...extra },
});

test('matches keyword case-insensitively', () => {
  const winner = pickWebsiteRule(
    [rule('piles')],
    { message: 'I need treatment for PILES urgently' },
  );
  assert.equal(winner?.rule._id, 'piles');
});

test('longest keyword wins', () => {
  const winner = pickWebsiteRule(
    [rule('hair'), rule('hair transplant')],
    { service: 'hair transplant cost?' },
  );
  assert.equal(winner?.rule._id, 'hair transplant');
});

test('prefers requirementNormalized when present', () => {
  const winner = pickWebsiteRule(
    [rule('Piles', { requirementNormalized: 'piles' })],
    { notes: 'piles' },
  );
  assert.equal(winner?.requirement, 'piles');
});

test('ignores non-requirement fields (no raw-body over-match)', () => {
  assert.equal(pickWebsiteRule([rule('phone')], { phone: '+14155552671' }), null);
  assert.equal(
    pickWebsiteRule([rule('circumcision')], { custom_field: 'circumcision enquiry' }),
    null,
  );
});

test('returns null when nothing matches', () => {
  assert.equal(pickWebsiteRule([rule('piles')], { message: 'hello' }), null);
  assert.equal(pickWebsiteRule([], { message: 'piles' }), null);
});

test('POST /website-lead stays mounted on the webhook router', () => {
  const posts = (webhookRouter.stack || [])
    .filter((layer) => layer.route?.methods?.post)
    .map((layer) => layer.route.path);
  assert.ok(posts.includes('/website-lead'), `expected /website-lead, got ${posts.join(',')}`);
});
