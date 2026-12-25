// Seed the Groq LLM provider for the voice database.
//
//  1. Upserts the `LLM` catalog entry so Groq + its models show up in the
//     agent builder's provider dropdown (GET /provider-config/available/llm).
//  2. Encrypts the Groq API key (AES-256-GCM with API_KEY_SECRET, same scheme
//     as providerConfigController) and upserts it into the acting tenant's
//     ProviderConfig (`Config.llms`), so flowController can inject it when a
//     flow selects provider=groq.
//
// Usage:
//   GROQ_API_KEY=gsk_xxx node scripts/seed-groq.js [--owner <nodeUserId>]
//
// The raw key is never written to disk — pass it via the environment. The
// default owner is the vivtejsoftwaresolutions voice account; override with
// --owner to target another node user's config.
import 'dotenv/config';
import crypto from 'crypto';
import mongoose from 'mongoose';
import LLM from '../models/LLM.js';
import Config from '../models/ProviderConfig.js';

// Current Groq production LLM models (console.groq.com/docs/models).
const GROQ_MODELS = [
  'llama-3.3-70b-versatile', // recommended default for voice
  'llama-3.1-8b-instant',    // fastest / cheapest
  'openai/gpt-oss-120b',     // OpenAI open-weight flagship
  'openai/gpt-oss-20b',      // fastest OpenAI open-weight
  'qwen/qwen3.8-27b',        // best Telugu/Indic fluency at low TTFB
  'qwen/qwen3.6-27b',        // Qwen variant
  'groq/compound',           // multi-tool orchestration
  'groq/compound-mini',      // lightweight orchestration
];

const DEFAULT_OWNER = '6a72de8e55b94b6bc5582071'; // vivtejsoftwaresolutions voice account

function encryptApiKey(value) {
  const sharedSecret = process.env.API_KEY_SECRET;
  if (!sharedSecret || sharedSecret.length < 32) {
    throw new Error('API_KEY_SECRET env var must be at least 32 characters long for AES-256 encryption.');
  }
  const key = crypto.createHash('sha256').update(sharedSecret).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString('base64')}.${authTag.toString('base64')}.${encrypted.toString('base64')}`;
}

(async () => {
  const owner = process.argv.find(a => a.startsWith('--owner='))?.split('=')[1]
    || process.env.GROQ_OWNER
    || DEFAULT_OWNER;

  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) {
    console.error('GROQ_API_KEY env var is required. Run with: GROQ_API_KEY=gsk_xxx node scripts/seed-groq.js');
    process.exit(1);
  }

  await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/ai-agent', {
    useNewUrlParser: true,
    useUnifiedTopology: true,
  });

  // 1. LLM catalog
  await LLM.updateOne(
    { provider: 'groq' },
    { $set: { provider: 'groq', models: GROQ_MODELS } },
    { upsert: true }
  );
  console.log('[seed-groq] LLM catalog upserted:', { provider: 'groq', models: GROQ_MODELS });

  // 2. Tenant provider config (encrypt key)
  const encrypted = encryptApiKey(apiKey);
  let config = await Config.findOne({ owner: new mongoose.Types.ObjectId(owner) });
  if (!config) {
    config = new Config({ owner: new mongoose.Types.ObjectId(owner), llms: [], stts: [], ttss: [], realtimeapis: [] });
  }
  const idx = (config.llms || []).findIndex(l => l.provider === 'groq');
  if (idx === -1) {
    config.llms.push({ provider: 'groq', api_key: encrypted });
  } else {
    config.llms[idx].api_key = encrypted;
  }
  await config.save();
  console.log(`[seed-groq] ProviderConfig llms updated for owner ${owner}:`, config.llms.map(l => l.provider));

  await mongoose.disconnect();
  console.log('[seed-groq] Done. Groq can now be selected in the agent builder (provider=groq).');
  process.exit(0);
})().catch(e => { console.error('[seed-groq] Failed:', e); process.exit(1); });
