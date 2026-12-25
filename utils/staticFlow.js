import crypto from 'crypto';

const DIGIT_RE = /^[0-9*#]$/;
const FIELD_RE = /^[a-z][a-z0-9_]{0,63}$/;
const SECRET_RE = /(?:password|passcode|otp|pin|cvv|card|authentication|secret)/i;

export function staticCallsEnabled() {
  return String(process.env.STATIC_AUDIO_CALLS_ENABLED || '').toLowerCase() === 'true';
}

export function validateStaticFlow(flow, assetsById) {
  const errors = [];
  if (!flow || flow.version !== 1 || !Array.isArray(flow.steps)) {
    return { errors: ['Static flow version must be 1 and steps must be an array.'], durationSeconds: 0 };
  }
  if (flow.steps.length < 1 || flow.steps.length > 20) errors.push('Static flow must contain 1 to 20 steps.');

  const ids = new Set();
  const fields = new Set();
  let questions = 0;
  let durationSeconds = 0;
  const requireAsset = (id, label) => {
    const asset = assetsById.get(String(id || ''));
    if (!asset || asset.status !== 'ready') {
      errors.push(`${label} must reference a ready audio asset owned by this workspace.`);
      return 0;
    }
    return Number(asset.durationSeconds) || 0;
  };

  // Flow-wide extras: one shared "wrong key" clip + the replay key.
  const invalidId = String(flow.default_invalid_audio_asset_id || '');
  let invalidDuration = 0;
  if (invalidId) {
    invalidDuration = requireAsset(invalidId, 'Invalid choice recording');
  }
  const repeatDigit = String(flow.repeat_digit ?? '*');
  if (repeatDigit !== '' && !DIGIT_RE.test(repeatDigit)) {
    errors.push('Repeat key must be a single key 0-9, * or # (empty disables it).');
  }

  flow.steps.forEach((step, index) => {    const prefix = `Step ${index + 1}`;
    if (!step?.id || ids.has(step.id)) errors.push(`${prefix} must have a unique id.`);
    else ids.add(step.id);

    if (step?.type === 'play_audio') {
      durationSeconds += requireAsset(step.audio_asset_id, `${prefix} audio`);
      return;
    }
    if (step?.type !== 'keypad_question') {
      errors.push(`${prefix} has an unsupported type.`);
      return;
    }

    questions += 1;
    if (!FIELD_RE.test(step.field_key || '') || fields.has(step.field_key)) {
      errors.push(`${prefix} must have a unique reporting field using lowercase letters, numbers, and underscores.`);
    } else fields.add(step.field_key);
    if (!String(step.question_label || '').trim()) errors.push(`${prefix} needs a question label.`);
    if (SECRET_RE.test(`${step.field_key || ''} ${step.question_label || ''}`)) errors.push(`${prefix} cannot collect passwords, OTPs, PINs, card details, or authentication secrets.`);
    const timeout = Number(step.timeout_seconds ?? 8);
    const attempts = Number(step.max_attempts ?? 2);
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 30) errors.push(`${prefix} timeout must be 1 to 30 seconds.`);
    if (!Number.isInteger(attempts) || attempts < 1 || attempts > 2) errors.push(`${prefix} max attempts must be 1 or 2.`);

    const options = Array.isArray(step.options) ? step.options : [];
    const digits = new Set();
    if (options.length < 1 || options.length > 12) errors.push(`${prefix} must have 1 to 12 keypad options.`);
    for (const option of options) {
      if (!DIGIT_RE.test(option?.digit || '') || digits.has(option.digit)) errors.push(`${prefix} option digits must be unique and use 0-9, * or #.`);
      else digits.add(option.digit);
      if (!String(option?.label || '').trim() || !String(option?.value || '').trim()) errors.push(`${prefix} options need labels and values.`);
    }
    if (repeatDigit && digits.has(repeatDigit)) {
      errors.push(`${prefix} uses ${repeatDigit} as an answer — pick a different repeat key.`);
    }

    const promptDuration = requireAsset(step.prompt_audio_asset_id, `${prefix} prompt`);
    const confirmationDuration = requireAsset(step.confirmation_audio_asset_id, `${prefix} confirmation`);
    durationSeconds += (promptDuration + timeout + invalidDuration) * attempts + confirmationDuration;
  });

  if (questions > 10) errors.push('Static flow cannot contain more than 10 keypad questions.');
  if (durationSeconds > 300) errors.push('Worst-case call duration cannot exceed five minutes.');
  return { errors: [...new Set(errors)], durationSeconds };
}

export function referencedAssetIds(flow) {
  const ids = new Set();
  if (flow?.default_invalid_audio_asset_id) ids.add(String(flow.default_invalid_audio_asset_id));
  for (const step of flow?.steps || []) {
    for (const key of ['audio_asset_id', 'prompt_audio_asset_id', 'confirmation_audio_asset_id']) {
      if (step?.[key]) ids.add(String(step[key]));
    }
  }
  return [...ids];
}

export function cloudinaryDeliverySignature(asset) {
  const secret = String(process.env.CLOUD_API_SECRET || '');
  if (!secret) throw new Error('Cloudinary signing is not configured.');
  const publicPath = `${asset.publicId}.${asset.format}`;
  return crypto.createHash('sha1').update(`${publicPath}${secret}`).digest('base64url').slice(0, 8);
}
