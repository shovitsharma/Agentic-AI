import mongoose from 'mongoose';
import dotenv from 'dotenv';

dotenv.config();

const run = async () => {
  await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/ai-agent');
  const FacebookLeadConnection = (await import('../models/FacebookLeadConnection.js')).default;
  const FacebookAdMapping = (await import('../models/FacebookAdMapping.js')).default;

  const legacy = await FacebookLeadConnection.find({ page_id: { $exists: true } }).lean();
  const byOwnerPage = new Map();
  for (const row of legacy) {
    const key = `${String(row.owner)}:${String(row.page_id)}`;
    const prev = byOwnerPage.get(key);
    if (!prev || new Date(row.updatedAt) > new Date(prev.updatedAt)) byOwnerPage.set(key, row);
  }

  let connections = 0;
  let mappings = 0;
  for (const row of byOwnerPage.values()) {
    const update = { default_flow: row.flow || null };
    if (!row.user_access_token) update.user_access_token = '';
    if (!row.default_flow && row.flow) update.default_flow = row.flow;
    await FacebookLeadConnection.updateOne({ _id: row._id }, { $set: update });
    connections += 1;
    // Preserve the old form whitelist as catch-all form mappings.
    for (const formId of row.form_ids || []) {
      await FacebookAdMapping.updateOne(
        { owner: row.owner, page_id: row.page_id, ad_id: '', form_id: String(formId) },
        { $setOnInsert: { campaign_id: '', flow: row.flow, enabled: true } },
        { upsert: true }
      ).catch(() => null);
      mappings += 1;
    }
  }
  console.log(`[FB migrate] ${connections} connections defaulted, ~${mappings} form mappings preserved`);
  await mongoose.disconnect();
};

run().catch((error) => { console.error('[FB migrate] failed:', error.message); process.exit(1); });
