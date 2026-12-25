import mongoose from 'mongoose';
import dotenv from 'dotenv';
import CallLog from '../models/CallLogs.js';
import Contact from '../models/Contact.js';
import BatchCall from '../models/BatchCall.js';
import Flow from '../models/Flow.js';
import User from '../models/User.js';
import SipTrunk from '../models/SipTrunk.js';
import { batchCallQueue } from '../config/queue.js';
import { dnsReadyPromise } from '../config/dnsResolver.js';
import { normalizePhoneNumber } from '../utils/phone.js';
import { getDncBlockedPhones } from '../utils/dialGates.js';

// Overdue callbacks still dial when less than this late; older ones are
// marked missed with a reason instead of vanishing silently.
const OVERDUE_GRACE_MS = 30 * 60 * 1000;

dotenv.config();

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

    console.log('[CallbackScheduler] MongoDB connected');
};

const processCallbackSchedules = async () => {
    try {
        await connectMongoDB();

        const pendingLogs = await CallLog.find({
            callback_scheduled: true,
            $or: [
                { callback_done: { $exists: false } },
                { callback_done: false }
            ]
        });

        if (!pendingLogs.length) return;

        for (const log of pendingLogs) {
            try {
                const callbackTime = new Date(log.callback_datetime);
                if (isNaN(callbackTime.getTime())) continue;

                const {
                    batch_call_id: batchCallId,
                    callback_notes: callbackNotes = '',
                    agent_id: agentId,
                    owner,
                    callback_datetime: callbackDateTime,
                } = log.toObject();

                if (!batchCallId) continue;

                const batchCallObjectId = mongoose.Types.ObjectId.isValid(batchCallId)
                    ? new mongoose.Types.ObjectId(batchCallId)
                    : batchCallId;

                const batch = await BatchCall.findById(batchCallObjectId)
                    .select('campaignId owner agentId batchName')
                    .lean();
                if (!batch) {
                    await CallLog.updateOne(
                        { _id: log._id },
                        { $set: { callback_done: true, callback_missed: true, callback_miss_reason: 'Batch no longer exists' } }
                    );
                    continue;
                }

                const referenceContact = await Contact.findOne({ batchCallId: batchCallObjectId }).lean();
                if (!referenceContact) continue;

                // Paused employee: don't queue the callback (it stays
                // pending and is picked up on resume).
                try {
                  const flowState = batch.agentId
                    ? await Flow.findById(batch.agentId).select('paused').lean()
                    : null;
                  if (flowState?.paused) continue;
                } catch (e) {
                  console.error('[CallbackScheduler] Paused check failed, continuing:', e.message);
                }

                // A requested callback is still suppressed when the number has
                // since joined the do-not-call list. (Recency is intentionally
                // not applied: the callback IS the wanted follow-up.)
                const normalizedPhone = normalizePhoneNumber(referenceContact.phoneNumber);
                if (normalizedPhone) {
                    const blocked = await getDncBlockedPhones(
                        owner || referenceContact.owner, [normalizedPhone]
                    );
                    if (blocked.size > 0) {
                        await CallLog.updateOne({ _id: log._id }, { $set: { callback_done: true } });
                        continue;
                    }
                }

                const newDynamicData = {
                    ...(referenceContact.dynamicData || {}),
                    callback_scheduled: true,
                    callback_notes: callbackNotes,
                };

                const scheduledDate = new Date(callbackDateTime);

                let contactDoc = await Contact.findOne({ batchCallId: batchCallObjectId, scheduledDateTime: scheduledDate });
                if (!contactDoc) {
                    contactDoc = await Contact.create({
                        batchCallId: batchCallObjectId,
                        owner: owner || referenceContact.owner,
                        agentId,
                        phoneNumber: referenceContact.phoneNumber,
                        dynamicData: newDynamicData,
                        scheduledDateTime: scheduledDate,
                        status: 'pending',
                        sourceFile: referenceContact.sourceFile || '',
                        rowIndex: referenceContact.rowIndex || 0,
                    });
                }

                const delayMs = scheduledDate.getTime() - Date.now();
                const overdueMs = -delayMs;
                if (delayMs <= 0 && overdueMs >= OVERDUE_GRACE_MS) {
                    await CallLog.updateOne(
                        { _id: log._id },
                        { $set: { callback_done: true, callback_missed: true, callback_miss_reason: 'Callback time passed over 30 minutes ago' } }
                    );
                    continue;
                }

                // Resolve trunk for the worker: owner's trunk with default fallback.
                const ownerId = owner || referenceContact.owner || batch.owner;
                let sipTrunkId;
                try {
                    const ownerUser = ownerId
                        ? await User.findById(ownerId).select('email').lean()
                        : null;
                    if (ownerUser?.email) {
                        sipTrunkId = await SipTrunk.getSipTrunkIdByEmail(ownerUser.email);
                    }
                } catch (trunkErr) {
                    console.error('[CallbackScheduler] Trunk lookup failed:', trunkErr.message);
                }
                if (!sipTrunkId) {
                    await CallLog.updateOne(
                        { _id: log._id },
                        { $set: { callback_done: true, callback_missed: true, callback_miss_reason: 'No SIP trunk available' } }
                    );
                    continue;
                }

                const effectiveDelay = Math.max(0, delayMs);
                const dialedLate = delayMs <= 0;
                const jobId = `callback-${batchCallId}-${agentId}-${scheduledDate.getTime()}`;
                const existingJob = await batchCallQueue.getJob(jobId);
                if (!existingJob) {
                    await batchCallQueue.add('processBatchCall', {
                        agentId: agentId || String(batch.agentId || referenceContact.agentId || ''),
                        batchCallId: String(batchCallId),
                        campaignId: String(batch.campaignId),
                        sip_trunk_id: sipTrunkId,
                        userId: String(ownerId || ''),
                        batchName: batch.batchName,
                        isCallback: true,
                        contactId: String(contactDoc._id),
                        callbackScheduledAt: scheduledDate,
                        ...(dialedLate ? { dialedLate: true } : {}),
                    }, {
                        jobId,
                        delay: effectiveDelay,
                        attempts: 1,
                        backoff: { type: 'exponential', delay: 60000 },
                    });
                }

                await CallLog.updateOne({ _id: log._id }, { $set: { callback_done: true } });
            } catch (logErr) {
            }
        }
    } catch (err) {
        console.error('[CallbackScheduler] Error:', err);
    }
};

const startCallbackScheduler = () => {
    processCallbackSchedules();
    setInterval(processCallbackSchedules, 60 * 1000);
};

export default startCallbackScheduler;
