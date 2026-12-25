import test from 'node:test';
import assert from 'node:assert/strict';
import { cloudinaryDeliverySignature, validateStaticFlow } from '../utils/staticFlow.js';

const assets = new Map([
  ['prompt', { status: 'ready', durationSeconds: 4 }],
  ['confirm', { status: 'ready', durationSeconds: 2 }],
]);

const validFlow = {
  version: 1,
  steps: [{
    id: 'attendance', type: 'keypad_question', field_key: 'event_attendance',
    question_label: 'Will you attend?', prompt_audio_asset_id: 'prompt',
    confirmation_audio_asset_id: 'confirm', timeout_seconds: 8, max_attempts: 2,
    options: [{ digit: '1', label: 'Yes', value: 'yes' }, { digit: '2', label: 'No', value: 'no' }],
  }],
};

test('accepts a valid keypad flow and calculates worst-case duration', () => {
  const result = validateStaticFlow(validFlow, assets);
  assert.deepEqual(result.errors, []);
  assert.equal(result.durationSeconds, 26);
});

test('rejects duplicate digits, unsafe fields, and missing assets', () => {
  const broken = structuredClone(validFlow);
  broken.steps[0].field_key = 'Secret PIN';
  broken.steps[0].options[1].digit = '1';
  broken.steps[0].prompt_audio_asset_id = 'missing';
  const result = validateStaticFlow(broken, assets);
  assert.match(result.errors.join(' '), /reporting field/);
  assert.match(result.errors.join(' '), /option digits/);
  assert.match(result.errors.join(' '), /ready audio asset/);
});

test('rejects flows over five minutes', () => {
  const longAssets = new Map([['prompt', { status: 'ready', durationSeconds: 145 }], ['confirm', { status: 'ready', durationSeconds: 2 }]]);
  const result = validateStaticFlow(validFlow, longAssets);
  assert.match(result.errors.join(' '), /five minutes/);
});

test('rejects questions that request authentication secrets', () => {
  const unsafe = structuredClone(validFlow);
  unsafe.steps[0].field_key = 'otp_code';
  unsafe.steps[0].question_label = 'Enter your OTP';
  const result = validateStaticFlow(unsafe, assets);
  assert.match(result.errors.join(' '), /cannot collect/);
});

test('signs an authenticated audio delivery path for the worker', () => {
  process.env.CLOUD_API_SECRET = 'secret';
  assert.equal(cloudinaryDeliverySignature({ publicId: 'folder/a', format: 'mp3' }), 'AqnKbQW1');
});
