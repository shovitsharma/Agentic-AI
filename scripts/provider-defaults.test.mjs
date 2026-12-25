// Provider-default resolution tests. Pure logic, no DB: `node --test scripts/provider-defaults.test.mjs`
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  SAFE_DEFAULTS,
  effectiveDefaults,
  voiceCompatible,
  defaultVoice,
  resolveFlowTts,
} from '../utils/providerDefaults.js';

describe('provider defaults', () => {
  it('falls back to safe builtin when nothing stored', () => {
    assert.deepEqual(effectiveDefaults(undefined), SAFE_DEFAULTS);
    assert.deepEqual(effectiveDefaults({}), SAFE_DEFAULTS);
  });

  it('accepts known providers, ignores unknown ones', () => {
    const out = effectiveDefaults({ tts: { provider: 'cartesia' }, stt: { provider: 'nope' } });
    assert.equal(out.tts.provider, 'cartesia');
    assert.equal(out.stt.provider, 'deepgram');
  });

  it('sarvam persona ids pass, cartesia uuids do not', () => {
    assert.equal(voiceCompatible('sarvam', 'kavitha_te_conversation'), true);
    assert.equal(voiceCompatible('sarvam', '56e35e2d-6eb6-4226-ab8b-9776515a7094'), false);
    assert.equal(voiceCompatible('sarvam', ''), false);
    assert.equal(voiceCompatible('cartesia', '56e35e2d-6eb6-4226-ab8b-9776515a7094'), true);
  });

  it('default voices are verified ids', () => {
    assert.equal(defaultVoice('sarvam', 'te-IN'), 'kavitha_te_conversation');
    assert.equal(defaultVoice('sarvam', 'hi-IN'), 'shubh_enhi_ads');
    assert.equal(defaultVoice('cartesia', 'te-IN'), '56e35e2d-6eb6-4226-ab8b-9776515a7094');
  });

  it('inheriting flow with compat voice keeps it silently', () => {
    const r = resolveFlowTts({ voice: 'pooja_te_conversation' }, effectiveDefaults(undefined));
    assert.equal(r.provider, 'sarvam');
    assert.equal(r.voice, 'pooja_te_conversation');
    assert.deepEqual(r.flags, []);
  });

  it('incompatible voice falls back with flag', () => {
    const r = resolveFlowTts(
      { voice: '56e35e2d-6eb6-4226-ab8b-9776515a7094' },
      effectiveDefaults(undefined),
    );
    assert.equal(r.voice, 'kavitha_te_conversation');
    assert.ok(r.flags.some((f) => f.startsWith('voice-incompatible:')));
  });

  it('pinned valid override is honored', () => {
    const r = resolveFlowTts(
      { inherit: false, provider: 'cartesia', model: 'sonic-3.5', voice: '56e35e2d-6eb6-4226-ab8b-9776515a7094' },
      effectiveDefaults(undefined),
    );
    assert.equal(r.provider, 'cartesia');
    assert.equal(r.voice, '56e35e2d-6eb6-4226-ab8b-9776515a7094');
    assert.deepEqual(r.flags, []);
  });

  it('pinned unknown provider falls back with flag', () => {
    const r = resolveFlowTts({ inherit: false, provider: 'nope' }, effectiveDefaults(undefined));
    assert.equal(r.provider, 'sarvam');
    assert.deepEqual(r.flags, ['unknown-provider:nope']);
  });
});
