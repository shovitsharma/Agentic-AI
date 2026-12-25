import mongoose from 'mongoose';
import dotenv from 'dotenv';
import BatchCall from '../models/BatchCall.js';
import Contact from '../models/Contact.js';
import { dnsReadyPromise } from '../config/dnsResolver.js';

dotenv.config();

// A run is only auto-failed when NOTHING moved for STALE_MS — long but
// progressing runs (any contact updated recently) are left alone.
const STALE_MS = Number(process.env.STALE_BATCH_MS || 2 * 60 * 60 * 1000);
const ACTIVE = ['processing', 'in_progress', 'running'];
const TERMINAL_CONTACT = ['completed', 'failed', 'cancelled'];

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
};

export const sweepStaleBatches = async () => {
  try {
    await connectMongoDB();
    const now = Date.now();
    const staleBefore = new Date(now - STALE_MS);

    const stuck = await BatchCall.find({
      status: { $in: ACTIVE },
      createdAt: { $lt: staleBefore },
    }).select('_id batchName campaignName status createdAt').lean();
    if (!stuck.length) return { finalized: 0, failed: 0 };

    let finalized = 0;
    let failed = 0;
    for (const batch of stuck) {
      try {
        const contacts = await Contact.find({ batchCallId: batch._id })
          .select('status updatedAt').lean();
        const live = contacts.filter((c) => !TERMINAL_CONTACT.includes(c.status));

        // Every contact reached a terminal state but the batch row never
        // flipped (finalize raced / worker died after last call): close it.
        if (live.length === 0) {
          const completed = contacts.filter((c) => c.status === 'completed').length;
          await BatchCall.findByIdAndUpdate(batch._id, {
            status: completed > 0 ? 'completed' : 'failed',
            ...(completed > 0 ? { completedAt: new Date() } : {
              failedAt: new Date(),
              errorMessage: 'Auto-closed: all contacts finished but the run never finalized.',
            }),
          }, { timeout: 20000 });
          finalized++;
          continue;
        }

        // Stranded only if no contact moved within STALE_MS either.
        const newest = contacts.reduce((m, c) => {
          const t = c.updatedAt ? new Date(c.updatedAt).getTime() : 0;
          return t > m ? t : m;
        }, 0);
        if (newest > now - STALE_MS) continue;

        await Contact.updateMany(
          { batchCallId: batch._id, status: { $in: ['pending', 'processing'] } },
          { $set: { status: 'failed', 'callResult.errorMessage': 'Auto-failed: no worker heartbeat (stalled run).' } }
        );
        await BatchCall.findByIdAndUpdate(batch._id, {
          status: 'failed',
          failedAt: new Date(),
          errorMessage: 'Auto-failed: worker lost — no progress for over 2 hours. Retry the run to redial.',
        }, { timeout: 20000 });
        failed++;
        console.log(`[StaleBatchSweeper] Auto-failed stalled batch ${batch._id} (${batch.campaignName || batch.batchName})`);
      } catch (err) {
        console.error('[StaleBatchSweeper] Failed for batch', String(batch._id), err.message);
      }
    }
    if (finalized || failed) console.log(`[StaleBatchSweeper] Done. finalized=${finalized} failed=${failed}`);
    return { finalized, failed };
  } catch (err) {
    console.error('[StaleBatchSweeper] Error:', err.message);
    return { finalized: 0, failed: 0 };
  }
};

const startStaleBatchSweeper = () => {
  sweepStaleBatches();
  setInterval(sweepStaleBatches, Number(process.env.STALE_BATCH_INTERVAL_MS || 10 * 60 * 1000));
};

export default startStaleBatchSweeper;
