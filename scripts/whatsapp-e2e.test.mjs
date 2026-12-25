import test from 'node:test';
import assert from 'node:assert/strict';
import { countTemplateVars, isWindowOpen, WINDOW_MS } from '../utils/whatsappSend.js';
import { normalizePhoneNumber } from '../utils/phone.js';

test('window is open only with inbound inside 24h', () => {
  const now = Date.now();
  assert.equal(isWindowOpen(new Date(now - 1000), now), true);
  assert.equal(isWindowOpen(new Date(now - WINDOW_MS + 1000), now), true);
  assert.equal(isWindowOpen(new Date(now - WINDOW_MS), now), false);
  assert.equal(isWindowOpen(new Date(now - 25 * 3600_000), now), false);
  assert.equal(isWindowOpen(null, now), false);
  assert.equal(isWindowOpen(undefined, now), false);
  assert.equal(isWindowOpen('not-a-date', now), false);
});

test('window accepts ISO strings as stored by mongo', () => {
  const now = Date.now();
  assert.equal(isWindowOpen(new Date(now - 3600_000).toISOString(), now), true);
});

test('counts template body variables by highest placeholder', () => {
  assert.equal(countTemplateVars('Hi {{1}}, code {{2}}'), 2);
  assert.equal(countTemplateVars('No vars here'), 0);
  assert.equal(countTemplateVars(''), 0);
  assert.equal(countTemplateVars(null), 0);
  assert.equal(countTemplateVars('{{1}} and {{1}} again'), 1);
  assert.equal(countTemplateVars('{{3}} skips ahead'), 3);
});

test('normalizes indian test recipient to E.164', () => {
  assert.equal(normalizePhoneNumber('8309382895', '91'), '+918309382895');
  assert.equal(normalizePhoneNumber('+918309382895'), '+918309382895');
});
