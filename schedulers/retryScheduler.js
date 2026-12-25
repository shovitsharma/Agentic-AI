import mongoose from 'mongoose';
import dotenv from 'dotenv';
import CallLog from '../models/CallLogs.js';
import Contact from '../models/Contact.js';
import Campaign from '../models/Campaign.js';
import { batchCallQueue } from '../config/queue.js';
import { dnsReadyPromise } from '../config/dnsResolver.js';
import { normalizePhoneNumber } from '../utils/phone.js';
import { getDncBlockedPhones, getRecentlyCalledPhones } from '../utils/dialGates.js';
import { markRetryExhausted } from '../utils/retryExhaustion.js';
import { buildRetryContactPayload } from '../utils/retryContact.js';

dotenv.config();

// Statuses that count as "customer did not pick up / call did not happen".
const RETRYABLE_STATUSES = ['missed', 'failed', 'no_answer'];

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

    console.log('[RetryScheduler] MongoDB connected');
};

const processRetrySchedules = async () => {
    try {
        await connectMongoDB();

        const campaigns = await Campaign.find({ 'retry.enabled': true }).lean();
        if (!campaigns.length) return;

        const campaignById = new Map(campaigns.map(c => [String(c._id), c]));

        const pendingLogs = await CallLog.find({
            call_status: { $in: RETRYABLE_STATUSES },
            campaign_id: { $in: [...campaignById.keys()] },
            batch_call_id: { $exists: true, $ne: null },
            retry_scheduled: { $ne: true },
        });

        if (!pendingLogs.length) return;

        for (const log of pendingLogs) {
            try {
                const {
                    batch_call_id: batchCallId,
                    campaign_id: campaignId,
                    phone_number: phoneNumber,
                    agent_id: agentId,
                    sip_trunk_id: sipTrunkId,
                    owner,
                } = log.toObject();

                if (!batchCallId || !phoneNumber) continue;

                const campaign = campaignById.get(String(campaignId));
                // Suppression gates: never re-dial opted-out or recently
                // called numbers, even when a retry would otherwise qualify.
                const normalizedPhone = normalizePhoneNumber(phoneNumber);
                if (!normalizedPhone) {
                    await CallLog.updateOne({ _id: log._id }, { $set: { retry_scheduled: true } });
                    continue;
                }
                const [dncBlocked, recentBlocked] = await Promise.all([
                    getDncBlockedPhones(owner, [normalizedPhone]),
                    getRecentlyCalledPhones(owner, [normalizedPhone], campaign?.recencyDays ?? 0),
                ]);
                if (dncBlocked.has(normalizedPhone) || recentBlocked.has(normalizedPhone)) {
                    await markRetryExhausted({
                        logId: log._id,
                        attempts: await CallLog.countDocuments({ batch_call_id: batchCallId, phone_number: phoneNumber }),
                        reason: dncBlocked.has(normalizedPhone) ? 'Suppressed by do-not-call list' : 'Suppressed by recent-call rule',
                    });
                    continue;
                }
                const maxAttempts = campaign?.retry?.max_attempts ?? 1;
                const intervalMinutes = campaign?.retry?.retry_interval_minutes ?? 30;

                const batchCallObjectId = mongoose.Types.ObjectId.isValid(batchCallId)
                    ? new mongoose.Types.ObjectId(batchCallId)
                    : batchCallId;

                // Attempts so far = every call log for this batch + phone
                // (original dial + previous retries). No state threading needed.
                const attemptsSoFar = await CallLog.countDocuments({
                    batch_call_id: batchCallId,
                    phone_number: phoneNumber,
                });
                const retriesDone = Math.max(attemptsSoFar - 1, 0);

                if (retriesDone >= maxAttempts) {
                    await markRetryExhausted({
                        logId: log._id,
                        attempts: attemptsSoFar,
                        reason: `Retry limit reached after ${attemptsSoFar} attempt${attemptsSoFar === 1 ? '' : 's'}`,
                    });
                    continue;
                }

                const referenceContact = await Contact.findOne({
                    batchCallId: batchCallObjectId,
                    phoneNumber,
                }).lean();
                if (!referenceContact) {
                    await CallLog.updateOne({ _id: log._id }, { $set: { retry_scheduled: true } });
                    continue;
                }

                // Schedule relative to when the failed call ended; if the
                // scheduler is catching up past-due, push out one minute.
                const failedAt = log.end_time || log.updated_at || log.created_at || new Date();
                let scheduledDate = new Date(new Date(failedAt).getTime() + intervalMinutes * 60 * 1000);
                if (scheduledDate.getTime() <= Date.now()) {
                    scheduledDate = new Date(Date.now() + 60 * 1000);
                }

                const retryAttempt = retriesDone + 1;

                await Contact.create(buildRetryContactPayload({
                    batchCallId: batchCallObjectId,
                    campaignId,
                    owner: owner || referenceContact.owner,
                    agentId: agentId || referenceContact.agentId,
                    phoneNumber: normalizedPhone,
                    dynamicData: {
                        ...(referenceContact.dynamicData || {}),
                        retry_attempt: retryAttempt,
                    },
                    scheduledDateTime: scheduledDate,
                    sourceFile: referenceContact.sourceFile,
                    rowIndex: referenceContact.rowIndex,
                }));

                const delayMs = Math.max(scheduledDate.getTime() - Date.now(), 0);
                const jobId = `retry-${batchCallId}-${phoneNumber}-${retryAttempt}`;
                const existingJob = await batchCallQueue.getJob(jobId);
                if (!existingJob) {
                    await batchCallQueue.add('processBatchCall', {
                        agentId: agentId || referenceContact.agentId,
                        batchCallId,
                        sip_trunk_id: sipTrunkId,
                        campaignId,
                        userId: owner || referenceContact.owner,
                        isRetry: true,
                        retryAttempt,
                    }, {
                        jobId,
                        delay: delayMs,
                        attempts: 1,
                        backoff: { type: 'exponential', delay: 60000 },
                    });
                }

                await CallLog.updateOne(
                    { _id: log._id },
                    { $set: { retry_scheduled: true, retry_attempt_scheduled: retryAttempt, retry_next_at: scheduledDate } }
                );

                console.log(`[RetryScheduler] Retry #${retryAttempt} for ${phoneNumber} (batch ${batchCallId}) at ${scheduledDate.toISOString()}`);
            } catch (logErr) {
                console.error('[RetryScheduler] Failed to schedule retry for log', log._id, logErr.message);
            }
        }
    } catch (err) {
        console.error('[RetryScheduler] Error:', err);
    }
};

const startRetryScheduler = () => {
    processRetrySchedules();
    setInterval(processRetrySchedules, 60 * 1000);
};

export { processRetrySchedules };
export default startRetryScheduler;
