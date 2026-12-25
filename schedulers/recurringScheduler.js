import mongoose from 'mongoose';
import dotenv from 'dotenv';
import Campaign from '../models/Campaign.js';
import BatchCall from '../models/BatchCall.js';
import Contact from '../models/Contact.js';
import SipTrunk from '../models/SipTrunk.js';
import User from '../models/User.js';
import { batchCallQueue } from '../config/queue.js';
import { dnsReadyPromise } from '../config/dnsResolver.js';

dotenv.config();

const INTERVALS = { daily: 86400000, weekly: 7 * 86400000 };
const ACTIVE_STATUSES = ['scheduled', 'processing', 'running', 'in_progress', 'paused'];

const connectMongoDB = async () => {
  if (mongoose.connection.readyState === 1) return;
  await dnsReadyPromise;
  await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/ai-agent', {
    useNewUrlParser: true,
    useUnifiedTopology: true,
    serverSelectionTimeoutMS: 30000,
    socketTimeoutMS: 45000,
    connectTimeoutMS: 30000,
  });
  console.log('[RecurringScheduler] MongoDB connected');
};

const processRecurringSchedules = async () => {
  try {
    await connectMongoDB();

    const campaigns = await Campaign.find({ 'recurring.mode': { $in: ['daily', 'weekly'] } }).lean();
    if (!campaigns.length) return;

    for (const campaign of campaigns) {
      try {
        const mode = campaign.recurring.mode;
        const maxRuns = campaign.recurring.maxRuns ?? 10;

        const runCount = await BatchCall.countDocuments({ campaignId: campaign._id });
        if (runCount >= maxRuns) continue;
        if (runCount === 0) continue;

        const active = await BatchCall.findOne({
          campaignId: campaign._id,
          status: { $in: ACTIVE_STATUSES },
        }).select('_id').lean();
        if (active) continue;

        const latest = await BatchCall.findOne({ campaignId: campaign._id })
          .sort({ createdAt: -1 })
          .lean();
        if (!latest || latest.status !== 'completed') continue;

        const finishedAt = latest.completedAt || latest.updatedAt || latest.createdAt;
        if (Date.now() - new Date(finishedAt).getTime() < INTERVALS[mode]) continue;

        // Clone the run: fresh pending contacts from the last run's numbers.
        const sourceContacts = await Contact.find({ batchCallId: latest._id })
          .select('phoneNumber dynamicData sourceFile rowIndex')
          .lean();
        const phones = [...new Set(sourceContacts.map(c => c.phoneNumber).filter(Boolean))];
        if (phones.length === 0) continue;

        const runNumber = runCount + 1;
        const ownerUser = await User.findById(latest.owner).select('email').lean();
        const sipTrunkId = latest.sipTrunkId || (ownerUser?.email ? await SipTrunk.getSipTrunkIdByEmail(ownerUser.email) : '') || '';
        if (!sipTrunkId) continue;
        const nextBatch = await BatchCall.create({
          batchName: `${latest.batchName || latest.campaignName} (run ${runNumber})`,
          campaignName: latest.campaignName,
          owner: latest.owner,
          agentId: latest.agentId,
          campaignId: latest.campaignId,
          sipTrunkId,
          recurringRunKey: `${String(campaign._id)}:${runNumber}`,
          documents: [],
          totalContacts: phones.length,
          phoneNumbers: phones,
          status: 'processing',
        });

        await Contact.insertMany(phones.map((phone, i) => {
          const src = sourceContacts.find(c => c.phoneNumber === phone) || {};
          return {
            batchCallId: nextBatch._id,
            campaignId: String(latest.campaignId),
            campaignName: latest.campaignName,
            owner: latest.owner,
            agentId: latest.agentId,
            phoneNumber: phone,
            dynamicData: src.dynamicData || {},
            sourceFile: src.sourceFile || '',
            rowIndex: i + 1,
            status: 'pending',
            createdAt: new Date(),
          };
        }));

        await batchCallQueue.add('processBatchCall', {
          agentId: String(latest.agentId),
          batchCallId: nextBatch._id.toString(),
          campaignId: String(latest.campaignId),
          userId: String(latest.owner),
          sip_trunk_id: sipTrunkId,
          batchName: nextBatch.batchName,
          isRecurring: true,
          runNumber,
        }, { attempts: 1, backoff: { type: 'exponential', delay: 5000 } });

        console.log(`[RecurringScheduler] Queued ${mode} run #${runNumber} for campaign ${campaign.campaignName}`);
      } catch (campaignErr) {
        console.error('[RecurringScheduler] Failed for campaign', campaign._id, campaignErr.message);
      }
    }
  } catch (err) {
    console.error('[RecurringScheduler] Error:', err);
  }
};

const startRecurringScheduler = () => {
  processRecurringSchedules();
  setInterval(processRecurringSchedules, 5 * 60 * 1000);
};

export default startRecurringScheduler;
