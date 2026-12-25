import mongoose from 'mongoose';
import '../models/WhatsAppConnection.js';
import '../models/WhatsAppMessage.js';
import WhatsAppConnection from '../models/WhatsAppConnection.js';
import WhatsAppMessage from '../models/WhatsAppMessage.js';

const duplicateGroups = async (Model, field) => Model.aggregate([
  { $match: { [field]: { $type: 'string', $ne: '' } } },
  { $group: { _id: `$${field}`, count: { $sum: 1 }, ids: { $push: '$_id' } } },
  { $match: { count: { $gt: 1 } } },
]);

const run = async () => {
  await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/ai-agent');
  const duplicatePhones = await duplicateGroups(WhatsAppConnection, 'phoneNumberId');
  const duplicateProviderIds = await duplicateGroups(WhatsAppMessage, 'providerMessageId');
  const missingPhoneIds = await WhatsAppConnection.countDocuments({ $or: [{ phoneNumberId: { $exists: false } }, { phoneNumberId: null }, { phoneNumberId: '' }] });
  if (duplicatePhones.length || duplicateProviderIds.length || missingPhoneIds) {
    console.error(JSON.stringify({ duplicatePhones, duplicateProviderIds, missingPhoneIds }, null, 2));
    throw new Error('Resolve reported WhatsApp duplicates before creating unique indexes');
  }
  // createIndexes is intentionally used instead of syncIndexes: syncIndexes can
  // drop an existing index before a replacement fails.
  await WhatsAppConnection.createIndexes();
  await WhatsAppMessage.createIndexes();
  console.log('[WhatsApp migrate] indexes synchronized');
  await mongoose.disconnect();
};

run().catch(async (error) => {
  console.error(`[WhatsApp migrate] failed: ${error.message}`);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
