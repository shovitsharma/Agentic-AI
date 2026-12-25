import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CALL_RETRY_DEFAULTS,
  buildCampaignRetryPolicy,
} from '../utils/callRetry.js';
import { buildRetryContactPayload } from '../utils/retryContact.js';

test('new campaigns default to retries off, two attempts, thirty minutes', () => {
  assert.deepEqual(buildCampaignRetryPolicy(), {
    enabled: false,
    max_attempts: CALL_RETRY_DEFAULTS.maxRetries,
    retry_interval_minutes: CALL_RETRY_DEFAULTS.intervalMinutes,
  });
});

test('campaign snapshot keeps the workspace retry setting', () => {
  assert.deepEqual(buildCampaignRetryPolicy({
    enabled: true,
    maxRetries: 4,
    intervalMinutes: 90,
  }), {
    enabled: true,
    max_attempts: 4,
    retry_interval_minutes: 90,
  });
});

test('campaign snapshot clamps unsafe values and rejects zero interval', () => {
  assert.deepEqual(buildCampaignRetryPolicy({
    enabled: true,
    maxRetries: 99,
    intervalMinutes: 0,
  }), {
    enabled: true,
    max_attempts: 10,
    retry_interval_minutes: 1,
  });
  assert.equal(buildCampaignRetryPolicy({ maxRetries: -3 }).max_attempts, 0);
});

test('scheduled retry rows carry the campaign id the contact model requires', () => {
  const campaignId = '66f1a2b3c4d5e6f708192a3b';
  const payload = buildRetryContactPayload({
    batchCallId: '66f1a2b3c4d5e6f708192a3c',
    campaignId,
    owner: '66f1a2b3c4d5e6f708192a3d',
    agentId: '66f1a2b3c4d5e6f708192a3e',
    phoneNumber: '+919876543210',
    dynamicData: { retry_attempt: 1 },
    scheduledDateTime: new Date('2026-10-21T10:00:00Z'),
    sourceFile: 'contacts.csv',
    rowIndex: 2,
  });
  assert.equal(payload.campaignId, campaignId);
  assert.equal(payload.status, 'pending');
  assert.equal(payload.dynamicData.retry_attempt, 1);
});
