import { batchCallQueue } from '../config/queue.js';
import { dnsReadyPromise } from '../config/dnsResolver.js';
import axios from 'axios';
import BatchCall from '../models/BatchCall.js';
import Contact from '../models/Contact.js';
import Campaign from '../models/Campaign.js';
import Flow from '../models/Flow.js';
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import cluster from 'cluster';
import { agentServiceUrl } from '../config/agentService.js';
import {
  getDncBlockedPhones,
  getRecentlyCalledPhones,
  windowCheck,
} from '../utils/dialGates.js';
import { budgetForBatchCall, budgetForCall } from '../controllers/billingController.js';

dotenv.config();

const connectMongoDB = async (retries = 5, delayMs = 5000) => {
  try {
    if (mongoose.connection.readyState !== 1) {
      await dnsReadyPromise;
      await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/ai-agent', {
        useNewUrlParser: true,
        useUnifiedTopology: true,
        serverSelectionTimeoutMS: 30000,
        socketTimeoutMS: 45000,
        connectTimeoutMS: 30000,
      });

      mongoose.connection.on('disconnected', () => {
        setTimeout(() => connectMongoDB().catch(() => {}), 5000);
      });
    }
  } catch (error) {
    if (retries > 0) {
      console.error(`[BatchProcessor] MongoDB connection error (${retries} retries left):`, error.message);
      await new Promise(resolve => setTimeout(resolve, delayMs));
      return connectMongoDB(retries - 1, delayMs * 2);
    }
    console.error('[BatchProcessor] MongoDB connection error:', error);
    throw error;
  }
};

const processCallbackCall = async (job) => {
  const { agentId, batchCallId, sip_trunk_id, campaignId, userId, contactId, dialedLate } = job.data;

  const contact = await Contact.findOne({ _id: contactId, batchCallId, status: 'pending' }).lean();
  if (!contact) {
    return { success: true, message: 'Callback contact already handled, nothing to dial.' };
  }

  const campaign = await Campaign.findById(campaignId).lean();
  if (!campaign) {
    throw new Error('Campaign no longer exists');
  }

  // DNC suppression is mandatory for every automated bulk callback.
  {
    const blocked = await getDncBlockedPhones(campaign.owner, [contact.phoneNumber]);
    if (blocked.size > 0) {
      await Contact.updateOne(
        { _id: contact._id },
        { $set: { status: 'cancelled', errorMessage: 'Suppressed: do-not-call list' } }
      );
      return { success: true, message: 'Callback suppressed: number on DNC list.' };
    }
  }

  // Paused employee: leave the callback pending (it retries on resume).
  try {
    const flowState = await Flow.findById(agentId).select('paused').lean();
    if (flowState?.paused) {
      return { success: true, message: 'Agent paused: callback left pending.' };
    }
  } catch (e) {
    console.error('[BatchProcessor] Paused check failed, continuing:', e.message);
  }

  // Temporal guardrails: wait for the next legal instant, but re-queue only
  // this callback job — the parent batch status is never touched here.
  const check = await windowCheck(campaign);
  if (!check.open) {
    if (check.opensAt) {
      const delay = Math.max(0, check.opensAt.getTime() - Date.now());
      await batchCallQueue.add('processBatchCall', job.data, {
        delay, attempts: 1,
        jobId: `callback-window-${contactId}-${check.opensAt.getTime()}`
      });
      return { success: true, rescheduled: true, message: check.reason };
    }
    throw new Error(check.reason || 'Outside dialing window.');
  }

  let caller_id;
  let callbackFlow = null;
  try {
    callbackFlow = await Flow.findById(agentId).lean();
    if (callbackFlow?.phone_number) caller_id = callbackFlow.phone_number;
  } catch (e) {
    console.error('[BatchProcessor] Caller ID lookup failed, using trunk default:', e.message);
  }

  // Spend gate: never dial a callback the wallet can't cover.
  let callbackBudget = null;
  try {
    callbackBudget = await budgetForCall(campaign.owner, callbackFlow || {});
  } catch (e) {
    console.error('[BatchProcessor] Callback spend gate blocked dial:', e.message);
    await Contact.updateOne(
      { _id: contact._id },
      { $set: { status: 'cancelled', errorMessage: 'Suppressed: insufficient credits. Top up and retry.' } }
    );
    return { success: true, message: 'Callback suppressed: insufficient credits.' };
  }

    const pythonServiceUrl = agentServiceUrl();
    const response = await axios.post(
      `${pythonServiceUrl}/telephony/batch/start`,
      {
        sip_trunk_id,
        phone_numbers: [contact.phoneNumber],
        batch_call_id: batchCallId,
        retry_count: 1,
        owner: userId,
        session_name: `callback-${contact.phoneNumber}`,
        ...(caller_id ? { caller_id } : {}),
        ...(callbackBudget ? { max_duration_minutes: callbackBudget.cappedMinutes } : {})
      },
    {
      params: { campaign_id: campaignId, agent_id: agentId },
      headers: { 'Content-Type': 'application/json' },
      timeout: 300000
    }
  );

  await Contact.updateOne(
    { _id: contact._id },
    { $set: { status: 'processing', ...(dialedLate ? { dialedLate: true } : {}) } }
  );

  return { success: true, message: `Callback dial initiated for ${contact.phoneNumber}`, response: response.data };
};

const processBatchCall = async (job) => {
  const processorStartedAt = Date.now();
  try {
    await connectMongoDB();

    const { agentId, batchCallId, sip_trunk_id, campaignId, userId, batchName } = job.data;

    if (!batchCallId) {
      throw new Error('Missing batchCallId in job data');
    }

    // Callback jobs dial exactly ONE contact. They never touch batch-wide
    // state (no batch status mutation, no whole-batch fetch) so a callback
    // can never redial the parent batch or corrupt its lifecycle.
    if (job.data.isCallback) {
      return await processCallbackCall(job);
    }

    await BatchCall.findByIdAndUpdate(batchCallId, { status: 'processing' }, { timeout: 20000 });

    const campaign = await Campaign.findById(campaignId).lean();
    if (!campaign) {
      throw new Error('Campaign no longer exists');
    }

    // Reuse the full flow for the pause check, caller ID, and spend gate.
    let flowDoc = null;
    try {
      flowDoc = await Flow.findById(agentId).lean();
      if (flowDoc?.paused) {
        await BatchCall.findByIdAndUpdate(batchCallId, { status: 'paused' });
        return { success: true, message: 'Agent paused: batch run parked.' };
      }
    } catch (e) {
      console.error('[BatchProcessor] Flow lookup failed, continuing:', e.message);
    }

    // Caller ID: prefer the number bound to this flow, else trunk default.
    const caller_id = flowDoc?.phone_number;

    let contacts = await Contact.find({
      batchCallId: batchCallId,
      status: 'pending'
    }).select('phoneNumber');

    // Second suppression pass (first happens at import): DNC + recency.
    const suppress = async (phones, reason) => {
      if (phones.length === 0) return;
      await Contact.updateMany(
        { batchCallId, phoneNumber: { $in: [...phones] }, status: 'pending' },
        { $set: { status: 'cancelled', errorMessage: reason } }
      );
    };
    // Run independent safety checks together, then apply DNC first so its
    // reason takes precedence when a number matches both checks.
    const numbers = contacts.map(c => c.phoneNumber);
    const [blocked, stale] = await Promise.all([
      getDncBlockedPhones(campaign.owner, numbers),
      campaign.recencyDays > 0
        ? getRecentlyCalledPhones(campaign.owner, numbers, campaign.recencyDays)
        : Promise.resolve(new Set())
    ]);
    if (blocked.size > 0) {
      await suppress(blocked, 'Suppressed: do-not-call list');
      contacts = contacts.filter(c => !blocked.has(c.phoneNumber));
    }
    if (stale.size > 0) {
      const stillEligible = new Set(contacts.map(c => c.phoneNumber));
      const staleEligible = new Set([...stale].filter(phone => stillEligible.has(phone)));
      await suppress(staleEligible, `Suppressed: called in the last ${campaign.recencyDays} days`);
      contacts = contacts.filter(c => !staleEligible.has(c.phoneNumber));
    }

    // Temporal guardrails: outside window/days/holiday the batch waits for
    // the next legal instant instead of dialing (or failing).
    const check = await windowCheck(campaign);
    if (!check.open) {
      if (check.opensAt) {
        const delay = Math.max(0, check.opensAt.getTime() - Date.now());
        await BatchCall.findByIdAndUpdate(batchCallId, {
          status: 'scheduled',
          scheduledDateTime: check.opensAt,
          errorMessage: `Waiting for dialing window: ${check.reason}`
        }, { timeout: 20000 });
        await batchCallQueue.add('processBatchCall', job.data, {
          delay, attempts: 1,
          jobId: `window-${batchCallId}-${check.opensAt.getTime()}`
        });
        return { success: true, rescheduled: true, message: check.reason };
      }
      throw new Error(check.reason || 'Outside dialing window.');
    }

    const phoneNumbers = contacts.map(contact => contact.phoneNumber);

    if (phoneNumbers.length === 0) {
      await BatchCall.findByIdAndUpdate(batchCallId, {
        status: 'completed',
        completedAt: new Date(),
        errorMessage: 'Completed: every contact was suppressed by DNC/recency rules.'
      }, { timeout: 20000 });
      return { success: true, message: 'No dialable contacts left after suppression.' };
    }

    // Spend gate: dial only what the wallet covers at full-call estimate.
    // The rest stay pending for a later run — never dial what can't be paid.
    let batchBudget;
    try {
      batchBudget = await budgetForBatchCall(campaign.owner, flowDoc || {}, phoneNumbers.length);
    } catch (e) {
      console.error('[BatchProcessor] Batch spend gate blocked dial:', e.message);
      await BatchCall.findByIdAndUpdate(batchCallId, {
        status: 'failed',
        failedAt: new Date(),
        errorMessage: 'Insufficient credits. Top up and retry the batch.'
      }, { timeout: 20000 });
      return { success: true, message: 'Batch held: insufficient credits.' };
    }
    const dialContacts = contacts.slice(0, batchBudget.dialCount);
    const dialNumbers = dialContacts.map(contact => contact.phoneNumber);
    const heldBack = contacts.length - dialContacts.length;

    const pythonServiceUrl = agentServiceUrl();
    const pythonStartAt = Date.now();

    const response = await axios.post(
      `${pythonServiceUrl}/telephony/batch/start`,
      {
        sip_trunk_id,
        phone_numbers: dialNumbers,
        batch_call_id: batchCallId,
        retry_count: 1,
        owner: userId,
        session_name: batchName,
        ...(Number.isInteger(campaign.concurrencyLimit) ? { concurrency_limit: campaign.concurrencyLimit } : {}),
        ...(caller_id ? { caller_id } : {}),
        ...(batchBudget.cappedMinutes ? { max_duration_minutes: batchBudget.cappedMinutes } : {})
      },
      {
        params: { campaign_id: campaignId, agent_id: agentId },
        headers: { 'Content-Type': 'application/json' },
        timeout: 300000
      }
    );
    console.log(`[BATCH-TIMING] batch=${batchCallId} node_pre_python_ms=${pythonStartAt - processorStartedAt} python_accept_ms=${Date.now() - pythonStartAt}`);

    await BatchCall.findOneAndUpdate({ _id: batchCallId, status: { $in: ['processing', 'running'] } }, {
      status: 'in_progress',
      ...(heldBack > 0 ? { errorMessage: `${heldBack} contact${heldBack === 1 ? '' : 's'} held back: insufficient credits for the full batch.` } : {})
    }, { timeout: 20000 });
    await Contact.updateMany(
      { _id: { $in: dialContacts.map(contact => contact._id) } },
      { $set: { status: 'processing' } }
    );

    return {
      success: true,
      message: `Started calls for ${dialNumbers.length} contacts${heldBack > 0 ? ` (${heldBack} held back: insufficient credits)` : ''}`,
      response: response.data
    };
  } catch (error) {
    console.error('[BatchProcessor] Error:', error.response?.data || error.message);

    // Callback failures are single-contact scoped: never fail the parent batch.
    if (job.data.batchCallId && !job.data.isCallback) {
      await BatchCall.findByIdAndUpdate(job.data.batchCallId, {
        status: 'failed',
        failedAt: new Date(),
        errorMessage: error.message
      }, { timeout: 20000 });
    }

    throw error;
  }
};

let processorInitialized = false;

const initializeProcessor = async () => {
  if (processorInitialized) return;

  try {
    await connectMongoDB();

    batchCallQueue.process('processBatchCall', async (job) => {
      return await processBatchCall(job);
    });

    processorInitialized = true;
  } catch (error) {
    console.error('[BatchProcessor] Init error:', error);
    processorInitialized = false;
    throw error;
  }
};

const isWorker = cluster.isWorker || !cluster.isPrimary;

if (isWorker) {
  initializeProcessor().catch(error => {
    console.error('[BatchProcessor] Failed to initialize:', error);
  });
}

const forceProcessWaitingJobs = async () => {
  try {
    const [waiting, active] = await Promise.all([
      batchCallQueue.getWaiting(),
      batchCallQueue.getActive()
    ]);

    if (waiting.length > 0 && active.length === 0) {
      for (const job of waiting.slice(0, 2)) {
        try {
          const result = await processBatchCall(job);
          await job.moveToCompleted(result, true);
        } catch (error) {
          console.error(`[BatchProcessor] Manual job ${job.id} failed:`, error.message);
          await job.moveToFailed(error, true);
        }
      }
    }
  } catch (error) {
    console.error('[BatchProcessor] Force process error:', error);
  }
};

export { batchCallQueue, processBatchCall, forceProcessWaitingJobs };
