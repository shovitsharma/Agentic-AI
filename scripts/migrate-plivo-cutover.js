/**
 * One-time Plivo hard-cutover migration.
 *
 * Points every stale TeleCMI/Piopiy trunk reference at the platform Plivo
 * trunk, retires old carrier records, and rewrites queued Bull jobs.
 *
 * Dry-run by default:
 *   node scripts/migrate-plivo-cutover.js
 * Apply:
 *   node scripts/migrate-plivo-cutover.js --apply
 * Optional explicit trunk:
 *   node scripts/migrate-plivo-cutover.js --apply --trunk-id ST_xxx
 */
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import { batchCallQueue } from '../config/queue.js';

dotenv.config();

const APPLY = process.argv.includes('--apply');
const trunkArgIndex = process.argv.indexOf('--trunk-id');
const trunkArg = trunkArgIndex >= 0 ? process.argv[trunkArgIndex + 1] : '';

const connect = async () => {
    const uri = process.env.MONGODB_URI || 'mongodb://localhost:27017/ai-agent';
    await mongoose.connect(uri);
    return mongoose.connection.db;
};

const plivoFilter = { provider: { $regex: /^plivo$/i } };

const staleFilter = (ids) => ({
    $or: [
        { sip_trunk_id: { $exists: false } },
        { sip_trunk_id: '' },
        { sip_trunk_id: null },
        { sip_trunk_id: { $nin: ids } },
    ],
});

const staleBatchFilter = (ids) => ({
    $or: [
        { sipTrunkId: { $exists: false } },
        { sipTrunkId: '' },
        { sipTrunkId: null },
        { sipTrunkId: { $nin: ids } },
    ],
});

async function main() {
    const db = await connect();
    const trunks = await db.collection('sip_trunks').find(plivoFilter).toArray();
    const target = trunkArg
        || process.env.DEFAULT_SIP_TRUNK_ID
        || trunks.sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0))[0]?.sip_trunk_id;

    if (!target) {
        throw new Error('No Plivo trunk found. Provision the platform line first, or pass --trunk-id.');
    }
    if (!trunks.some((t) => String(t.sip_trunk_id) === String(target))) {
        throw new Error(`Trunk ${target} is not registered in sip_trunks with provider=plivo.`);
    }

    const plivoIds = [...new Set([...trunks.map((t) => String(t.sip_trunk_id)), String(target)])];
    const flowsFilter = staleFilter(plivoIds);
    const batchesFilter = staleBatchFilter(plivoIds);
    const logsFilter = staleFilter(plivoIds);

    const [flowsCount, batchesCount, logsCount] = await Promise.all([
        db.collection('flows').countDocuments(flowsFilter),
        db.collection('batchcalls').countDocuments(batchesFilter),
        db.collection('call_logs').countDocuments(logsFilter),
    ]);

    const queued = await batchCallQueue.getJobs(['waiting', 'delayed', 'paused']);
    const staleJobs = queued.filter((job) => !plivoIds.includes(String(job?.data?.sip_trunk_id || '')));

    console.log(`Target Plivo trunk: ${target}`);
    console.log(`Stale flows: ${flowsCount}`);
    console.log(`Stale batch calls: ${batchesCount}`);
    console.log(`Stale call logs: ${logsCount}`);
    console.log(`Stale queued jobs: ${staleJobs.length}`);

    if (!APPLY) {
        console.log('Dry run only. Re-run with --apply to write changes.');
        return;
    }

    await db.collection('flows').updateMany(flowsFilter, { $set: { sip_trunk_id: String(target) } });
    await db.collection('batchcalls').updateMany(batchesFilter, { $set: { sipTrunkId: String(target) } });
    await db.collection('call_logs').updateMany(logsFilter, { $set: { sip_trunk_id: String(target) } });

    for (const job of staleJobs) {
        job.data.sip_trunk_id = String(target);
        await job.update(job.data);
    }

    const retired = await db.collection('sip_trunks').updateMany(
        { provider: { $in: ['telecmi', 'piopiy'] } },
        { $set: { retired: true, retiredAt: new Date() } }
    );

    console.log(`Updated flows: ${flowsCount}`);
    console.log(`Updated batch calls: ${batchesCount}`);
    console.log(`Updated call logs: ${logsCount}`);
    console.log(`Updated queued jobs: ${staleJobs.length}`);
    console.log(`Retired old carrier trunks: ${retired.modifiedCount}`);
}

try {
    await main();
} catch (error) {
    console.error('Migration failed:', error.message);
    process.exitCode = 1;
} finally {
    await batchCallQueue.close();
    await mongoose.disconnect();
}
