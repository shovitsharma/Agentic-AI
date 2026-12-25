import axios from 'axios';
import crypto from 'crypto';
import ErrorWrapper from '../errors/ErrorWrapper.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import BillingWallet from '../models/BillingWallet.js';
import BillingLedgerEntry from '../models/BillingLedgerEntry.js';
import BillingPaymentOrder from '../models/BillingPaymentOrder.js';
import BillingWebhookEvent from '../models/BillingWebhookEvent.js';
import BillingPackage, { activePackage } from '../models/BillingPackage.js';
import CallLog from '../models/CallLogs.js';
import mongoose from 'mongoose';
import { affordableMinutes, capMinutes, blockPaise, estimatePaise, staticCallBudget } from '../utils/billing.js';
import { tierForFlow } from '../utils/voiceTiers.js';
import BatchCall from '../models/BatchCall.js';
import Flow from '../models/Flow.js';
import { agentServiceUrl } from '../config/agentService.js';

const BLOCK_MIN_GUARD = 0.5;

const ownerId = (req) => req.user._id;
const toMoney = (paise) => ({ paise, inr: Number((paise / 100).toFixed(2)) });

// Top-up bounds from env (rupees; MAX empty/unset = no ceiling). Invalid MIN
// falls back to ₹1 (Razorpay floor) so a typo never locks top-ups out.
const topupBounds = () => {
  const minRupees = Number(process.env.MIN_TOPUP_AMOUNT);
  const maxRupees = Number(process.env.MAX_TOPUP_AMOUNT);
  const minPaise = Number.isFinite(minRupees) && minRupees > 0 ? Math.round(minRupees * 100) : 100;
  const maxPaise = Number.isFinite(maxRupees) && maxRupees > 0 ? Math.round(maxRupees * 100) : null;
  return { minPaise, maxPaise };
};
const boundsMessage = ({ minPaise, maxPaise }) =>
  maxPaise !== null
    ? `Top-up must be between ₹${(minPaise / 100).toLocaleString('en-IN')} and ₹${(maxPaise / 100).toLocaleString('en-IN')}.`
    : `Enter an amount of at least ₹${(minPaise / 100).toLocaleString('en-IN')}.`;
const walletFor = (owner) => BillingWallet.findOneAndUpdate({ owner }, { $setOnInsert: { owner } }, { upsert: true, new: true });
const publicEntry = (entry) => ({ ...entry, amount: toMoney(entry.amountPaise), balanceAfter: toMoney(entry.balanceAfterPaise) });

// Tamper-evident ledger: every entry chains the previous entry's hash.
// Anyone editing an amount breaks the chain, detected by verifyChain.
const chainSecret = () => process.env.LEDGER_HMAC_SECRET || process.env.RAZORPAY_KEY_SECRET || 'dev-only-ledger-secret';
const hashEntry = (prevHash, { owner, type, amountPaise, balanceAfterPaise, source, sourceId }) =>
  crypto.createHmac('sha256', chainSecret()).update([prevHash, String(owner), type, amountPaise, balanceAfterPaise, source, sourceId].join('|')).digest('hex');
const lastEntryHash = async (owner, session) => {
  const q = BillingLedgerEntry.findOne({ owner }).sort({ createdAt: -1 }).lean();
  const last = session ? await q.session(session) : await q;
  return last?.entryHash || 'GENESIS';
};
const chainedEntry = async (owner, fields, session) => {
  const prevHash = await lastEntryHash(owner, session);
  return { ...fields, prevHash, entryHash: hashEntry(prevHash, { owner, ...fields }) };
};
const RATES = { static: 200, value: 350, standard: 500, premium: 680 };
const ownerMatch = (owner) => ({ $or: [{ owner }, { owner: String(owner) }] });

// Package rates with a 60s cache; hardcoded RATES stay as fallback.
let rateCache = { at: 0, rates: RATES };
const packageRates = async () => {
  if (Date.now() - rateCache.at < 60_000) return rateCache.rates;
  try {
    const pkg = await activePackage();
    const rates = { ...RATES };
    for (const t of pkg?.tiers || []) rates[t.tier] = t.ratePaisePerMin;
    rateCache = { at: Date.now(), rates };
  } catch { /* keep last good */ }
  return rateCache.rates;
};
const rateForTier = async (tier) => {
  const rates = await packageRates();
  return rates[String(tier || 'standard').toLowerCase()] || rates.standard;
};

const callChargePaise = async (call) => {
  if (call?.answered !== true || String(call.call_status || '').toLowerCase() !== 'completed') return 0;
  const duration = Number(call.call_duration_seconds || 0);
  // Proportional per-second billing (matches python cost_for_call). Falls
  // back to raw duration when billable_minutes is missing/stale.
  const minutes = Number(call.billable_minutes) > 0 ? Number(call.billable_minutes) : duration / 60;
  if (!Number.isFinite(minutes) || minutes <= 0) return 0;
  const rate = await rateForTier(call.voice_tier);
  return Math.round(minutes * rate);
};

export const assertSufficientCredits = async (owner) => {
  const wallet = await walletFor(owner);
  if (wallet.balancePaise < 1) throw new ErrorHandler(402, 'Insufficient credits. Add credits before placing calls.');
  return wallet;
};

// Pre-call budget: what the balance affords at the tier rate. Throws 402
// only when not even one 30s block is affordable; otherwise returns the cap
// the call must be bounded by (callers pass it down as max duration).
export const quoteCallBudget = async (owner, tier, flowMaxMinutes) => {
  const ratePaise = await rateForTier(tier);
  const flowMax = Number(flowMaxMinutes) > 0 ? Number(flowMaxMinutes) : 2;
  const wallet = await walletFor(owner);
  const cap = capMinutes(wallet.balancePaise, ratePaise, flowMax);
  if (cap === null || cap < BLOCK_MIN_GUARD) {
    throw new ErrorHandler(402, `Insufficient credits for a ${tier || 'standard'}-tier call. Top up to place calls.`);
  }
  return { balancePaise: wallet.balancePaise, ratePaise, affordableMinutes: affordableMinutes(wallet.balancePaise, ratePaise), cappedMinutes: cap, blockPaise: blockPaise(ratePaise) };
};

// Mid-call single-block debit, called by the python ticker every 30s.
// Idempotent per (call, block): retries hit the unique index and report duplicate.
export const debitCallBlock = async ({ callLogId, owner, blockNo }) => {
  if (!mongoose.isValidObjectId(callLogId) || !mongoose.isValidObjectId(owner)) {
    throw new ErrorHandler(400, 'Invalid tick reference.');
  }
  const block = Number(blockNo);
  if (!Number.isSafeInteger(block) || block < 1) throw new ErrorHandler(400, 'Invalid tick block number.');
  const call = await CallLog.findById(callLogId).select('voice_tier answered call_status owner').lean();
  if (!call) throw new ErrorHandler(404, 'Call log not found.');
  // Bind the debit to the call's own owner: a service caller must not be
  // able to debit an arbitrary wallet by pairing IDs in the body.
  const callOwner = call.owner;
  if (!callOwner || String(callOwner) !== String(owner)) throw new ErrorHandler(404, 'Call log not found.');
  const docOwner = callOwner;
  const amountPaise = blockPaise(await rateForTier(call.voice_tier));
  const sourceId = `${callLogId}#b${block}`;
  const session = await mongoose.startSession();
  try {
    let result = { charged: false };
    await session.withTransaction(async () => {
      // True-up already settled this call: late ticks must not double-charge.
      const settled = await BillingLedgerEntry.findOne({ owner: docOwner, source: 'call', sourceId: String(callLogId) }).session(session).lean();
      if (settled) { result = { charged: true, duplicate: true, amountPaise: settled.amountPaise }; return; }
      const wallet = await walletFor(docOwner).session(session);
      const updatedWallet = await BillingWallet.findOneAndUpdate(
        { _id: wallet._id, balancePaise: { $gte: amountPaise } },
        { $inc: { balancePaise: -amountPaise } },
        { new: true, session }
      );
      if (!updatedWallet) {
        const dup = await BillingLedgerEntry.findOne({ owner: docOwner, source: 'call-block', sourceId }).session(session).lean();
        if (dup) { result = { charged: true, duplicate: true, amountPaise: dup.amountPaise }; return; }
        const err = new ErrorHandler(402, 'Insufficient credits.');
        err.code = 'INSUFFICIENT_CREDITS';
        throw err;
      }
      try {
        await BillingLedgerEntry.create([await chainedEntry(docOwner, {
          owner: docOwner, wallet: wallet._id, type: 'debit', amountPaise,
          balanceAfterPaise: updatedWallet.balancePaise,
          description: `Call usage block ${block}`, source: 'call-block', sourceId,
          metadata: { callId: String(callLogId), blockNo: block, voiceTier: call.voice_tier },
        }, session)], { session });
      } catch (e) {
        if (e?.code === 11000) { result = { charged: true, duplicate: true, amountPaise }; return; }
        throw e;
      }
      result = { charged: true, amountPaise, balancePaise: updatedWallet.balancePaise };
    });
    return result;
  } finally {
    await session.endSession();
  }
};

// Sandbox "Try it" message: flat 10 paise (0.1 credits). Charged after a
// successful reply — never for failures. Throws 402 when the wallet cannot
// cover it; callers pre-check with this same function in dry-run.
export const SANDBOX_MESSAGE_PAISE = 10;
export const debitSandboxMessage = async ({ owner, flowId, chars = 0 }) => {
  if (!mongoose.isValidObjectId(owner)) throw new ErrorHandler(400, 'Invalid owner reference.');
  const amountPaise = SANDBOX_MESSAGE_PAISE;
  const sourceId = `sandbox:${String(flowId)}:${Date.now()}`;
  const session = await mongoose.startSession();
  try {
    let result = { charged: false };
    await session.withTransaction(async () => {
      const wallet = await walletFor(owner).session(session);
      const updatedWallet = await BillingWallet.findOneAndUpdate(
        { _id: wallet._id, balancePaise: { $gte: amountPaise } },
        { $inc: { balancePaise: -amountPaise } },
        { new: true, session }
      );
      if (!updatedWallet) {
        const err = new ErrorHandler(402, 'Insufficient credits. Top up to use Try-it messages.');
        err.code = 'INSUFFICIENT_CREDITS';
        throw err;
      }
      await BillingLedgerEntry.create([await chainedEntry(owner, {
        owner, wallet: wallet._id, type: 'debit', amountPaise,
        balanceAfterPaise: updatedWallet.balancePaise,
        description: 'Sandbox Try-it message', source: 'sandbox', sourceId,
        metadata: { flowId: String(flowId), messageChars: Number(chars) || 0 },
      }, session)], { session });
      result = { charged: true, amountPaise, balancePaise: updatedWallet.balancePaise };
    });
    return result;
  } finally {
    await session.endSession();
  }
};

// Budget for one call: tier from the flow, cap from balance. Throws 402
// when not even a 30s block is affordable. Callers pass cappedMinutes down
// as the call's max duration.
export const budgetForCall = async (owner, flow) => {
  const tier = tierForFlow(flow) || 'standard';
  const configuredMax = Number(flow?.global_settings?.call_settings?.max_call_duration_minutes);
  const staticSeconds = Number(flow?.static_flow?.worst_case_duration_seconds);
  const flowMax = flow?.outbound_mode === 'static' && staticSeconds > 0
    ? staticSeconds / 60
    : (Number.isFinite(configuredMax) && configuredMax > 0 ? configuredMax : 2);
  if (flow?.outbound_mode === 'static') {
    const ratePaise = await rateForTier(tier);
    const wallet = await walletFor(owner);
    const budget = staticCallBudget(wallet.balancePaise, ratePaise, flowMax);
    if (!budget) {
      throw new ErrorHandler(402, 'Insufficient credits for the complete static call. Add credits before dialing.');
    }
    return {
      tier, balancePaise: wallet.balancePaise, ratePaise,
      affordableMinutes: affordableMinutes(wallet.balancePaise, ratePaise),
      cappedMinutes: budget.cappedMinutes, blockPaise: blockPaise(ratePaise),
    };
  }
  const quote = await quoteCallBudget(owner, tier, flowMax);
  return { tier, ...quote, cappedMinutes: flowMax };
};

// Budget for a bulk dial: single-call gate plus how many full calls the
// balance covers. Workers trim the dial list to dialCount and leave the rest
// pending for a later run — never dial what can't be paid for.
export const budgetForBatchCall = async (owner, flow, contactCount) => {
  const budget = await budgetForCall(owner, flow);
  const perCallPaise = estimatePaise(budget.ratePaise, budget.cappedMinutes);
  const affordable = perCallPaise > 0 ? Math.floor(budget.balancePaise / perCallPaise) : 0;
  return { ...budget, perCallPaise, dialCount: Math.max(0, Math.min(Number(contactCount) || 0, affordable)) };
};

export const tickCallUsage = ErrorWrapper(async (req, res) => {
  const result = await debitCallBlock(req.body || {});
  res.json({ success: true, data: result });
});

export const debitCallUsage = async (callId, owner) => {
  if (!mongoose.isValidObjectId(callId) || !mongoose.isValidObjectId(owner)) return { charged: false, reason: 'invalid_reference' };
  const session = await mongoose.startSession();
  let result = { charged: false, reason: 'not_billable' };
  try {
    await session.withTransaction(async () => {
      const call = await CallLog.findOne({ _id: callId, ...ownerMatch(owner) }).session(session).lean();
      if (!call) return;
      const totalPaise = await callChargePaise(call);
      const sourceId = String(call._id);
      const existing = await BillingLedgerEntry.findOne({ owner, source: 'call', sourceId }).session(session).lean();
      if (existing) {
        result = { charged: true, duplicate: true, amountPaise: existing.amountPaise };
        return;
      }
      // Mid-call ticks pre-collect whole 30s blocks while the final charge
      // is proportional per second — so a short call overpays mid-call and
      // the difference is credited back here. Ticks + true-up + refund can
      // never double-charge or double-refund (idempotent per sourceId).
      const [ticked] = await BillingLedgerEntry.aggregate([
        // Aggregations do not cast string IDs like model queries do.
        { $match: { owner: new mongoose.Types.ObjectId(String(owner)), source: 'call-block', sourceId: { $regex: `^${sourceId}#b` } } },
        { $group: { _id: null, paise: { $sum: '$amountPaise' } } },
      ]).session(session);
      const tickedPaise = ticked?.paise || 0;
      const amountPaise = totalPaise - tickedPaise;
      if (amountPaise === 0) {
        result = { charged: true, duplicate: true, amountPaise: tickedPaise };
        return;
      }
      if (amountPaise < 0 || (!totalPaise && tickedPaise > 0)) {
        const refundId = `${sourceId}#refund`;
        const refunded = await BillingLedgerEntry.findOne({ owner, source: 'refund', sourceId: refundId }).session(session).lean();
        if (refunded) {
          result = { charged: true, duplicate: true, amountPaise: tickedPaise };
          return;
        }
        // amountPaise < 0 → final charge smaller than ticks: refund the
        // difference. totalPaise === 0 → call ended unbillable (missed/failed)
        // after ticks: credit every ticked block back instead of stranding it.
        const refundPaise = amountPaise < 0 ? -amountPaise : tickedPaise;
        const wallet = await walletFor(owner).session(session);
        const updatedWallet = await BillingWallet.findOneAndUpdate(
          { _id: wallet._id },
          { $inc: { balancePaise: refundPaise } },
          { new: true, session }
        );
        try {
          await BillingLedgerEntry.create([await chainedEntry(owner, {
            owner, wallet: wallet._id, type: 'refund', amountPaise: refundPaise,
            balanceAfterPaise: updatedWallet.balancePaise,
            description: 'Call usage refund (unused partial block)', source: 'refund', sourceId: refundId,
            metadata: { callId: sourceId, durationSeconds: call.call_duration_seconds, billableMinutes: call.billable_minutes, voiceTier: call.voice_tier, tickedPaise, totalPaise },
          }, session)], { session });
        } catch (e) {
          if (e?.code === 11000) { result = { charged: true, duplicate: true, amountPaise: tickedPaise }; return; }
          throw e;
        }
        result = { charged: true, refunded: true, amountPaise: refundPaise, balancePaise: updatedWallet.balancePaise };
        return;
      }
      // Unbillable call with no ticks: nothing owed, nothing to settle.
      if (!totalPaise) return;
      const wallet = await walletFor(owner).session(session);
      const updatedWallet = await BillingWallet.findOneAndUpdate(
        { _id: wallet._id, balancePaise: { $gte: amountPaise } },
        { $inc: { balancePaise: -amountPaise } },
        { new: true, session }
      );
      if (!updatedWallet) {
        result = { charged: false, reason: 'insufficient_credits', amountPaise };
        return;
      }
      await BillingLedgerEntry.create([await chainedEntry(owner, {
        owner, wallet: wallet._id, type: 'debit', amountPaise,
        balanceAfterPaise: updatedWallet.balancePaise,
        description: 'Answered call usage', source: 'call', sourceId,
        metadata: { callId: sourceId, durationSeconds: call.call_duration_seconds, billableMinutes: call.billable_minutes, voiceTier: call.voice_tier, tickedPaise: ticked?.paise || 0, totalPaise },
      }, session)], { session });
      result = { charged: true, amountPaise, balancePaise: updatedWallet.balancePaise };
    });
  } finally {
    await session.endSession();
  }
  return result;
};

let reconcileRunning = false;
export const reconcileUsage = async () => {
  // Never overlap runs: a slow pass must not stack behind the interval.
  if (reconcileRunning) return 0;
  reconcileRunning = true;
  try {
  // Only owners holding a balance can settle anything — checking the rest
  // every tick is pure DB churn that also starves new work behind it.
  const fundedOwners = await BillingWallet.distinct('owner', { balancePaise: { $gt: 0 } });
  if (!fundedOwners.length) return 0;
  const ownerForms = fundedOwners.flatMap((o) => [o, String(o)]);
  // Skip calls that already have a debit ledger row, otherwise the oldest
  // 200 window re-chews the same unsettleable rows forever and new calls
  // starve. sourceId is stored as a string, so compare against stringified _id.
  const calls = await CallLog.aggregate([
    { $match: { answered: true, call_status: 'completed', cost_inr: { $gt: 0 }, owner: { $in: ownerForms } } },
    { $addFields: { _idStr: { $toString: '$_id' } } },
    { $lookup: { from: 'billingledgerentries', let: { sid: '$_idStr' }, pipeline: [
      { $match: { $expr: { $or: [
        { $and: [ { $eq: ['$source', 'call'] }, { $eq: ['$type', 'debit'] }, { $eq: ['$sourceId', '$$sid'] } ] },
        { $and: [ { $eq: ['$source', 'refund'] }, { $eq: ['$sourceId', { $concat: ['$$sid', '#refund'] }] } ] },
      ] } } },
      { $limit: 1 },
    ], as: '_settled' } },
    { $match: { _settled: { $size: 0 } } },
    { $sort: { created_at: 1 } },
    { $limit: 200 },
    { $unset: ['_settled', '_idStr'] },
  ]);
  let settled = 0;
  for (const call of calls) {
    const owner = String(call.owner || '');
    const result = await debitCallUsage(call._id, owner).catch(() => ({ charged: false }));
    if (result.charged && !result.duplicate) settled += 1;
  }
  return settled;
  } finally {
    reconcileRunning = false;
  }
};

let watchingBatches = false;
// Mid-batch drain guard: every minute, pause running batches whose owner
// can't cover one more block at the batch tier. Resume is manual via the UI
// (re-gated + re-capped), so top-ups flow back without surprise spend.
export const watchBatchWallets = async () => {
  if (watchingBatches) return 0;
  watchingBatches = true;
  try {
    const running = await BatchCall.find({ status: { $in: ['in_progress', 'running'] } }).select('_id owner agentId').lean();
    let paused = 0;
    for (const batch of running) {
      try {
        const flow = batch.agentId ? await Flow.findById(batch.agentId).lean() : null;
        const tier = tierForFlow(flow) || 'standard';
        const wallet = await walletFor(batch.owner);
        if (wallet.balancePaise >= blockPaise(await rateForTier(tier))) continue;
        await axios.post(`${agentServiceUrl()}/telephony/batch/pause/${batch._id}`, null, { timeout: 15000 });
        await BatchCall.updateOne(
          { _id: batch._id },
          { $set: { status: 'paused', errorMessage: 'Auto-paused: insufficient credits. Top up and resume.' } }
        );
        paused += 1;
      } catch (error) {
        console.error(`[Billing] Batch watchdog failed for ${batch._id}:`, error.message);
      }
    }
    return paused;
  } finally {
    watchingBatches = false;
  }
};

export const getSummary = ErrorWrapper(async (req, res) => {
  const wallet = await walletFor(ownerId(req));
  const since = new Date(); since.setDate(1); since.setHours(0, 0, 0, 0);
  const [month, billableCalls, settledCalls] = await Promise.all([
    BillingLedgerEntry.aggregate([
    { $match: { owner: ownerId(req), type: { $in: ['debit', 'refund'] }, createdAt: { $gte: since } } },
    { $group: { _id: null,
      paise: { $sum: { $cond: [{ $eq: ['$type', 'refund'] }, { $multiply: ['$amountPaise', -1] }, '$amountPaise'] } },
      calls: { $sum: { $cond: [{ $eq: ['$type', 'refund'] }, 0, 1] } } } },
    ]).then((rows) => rows[0]),
    CallLog.countDocuments({ ...ownerMatch(ownerId(req)), answered: true, call_status: 'completed', cost_inr: { $gt: 0 } }),
    BillingLedgerEntry.countDocuments({ owner: ownerId(req), source: 'call', type: 'debit' }),
  ]);
  const balance = toMoney(wallet.balancePaise);
  res.json({ success: true, data: {
    balance, lowBalance: wallet.balancePaise <= wallet.lowBalanceThresholdPaise,
    lowBalanceThreshold: toMoney(wallet.lowBalanceThresholdPaise),
    spentThisMonth: toMoney(month?.paise || 0), callsThisMonth: month?.calls || 0,
    pendingReconciliation: billableCalls > settledCalls,
  } });
});

export const getTransactions = ErrorWrapper(async (req, res) => {
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 25));
  const filter = { owner: ownerId(req) };
  const [entries, total] = await Promise.all([
    BillingLedgerEntry.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    BillingLedgerEntry.countDocuments(filter),
  ]);
  res.json({ success: true, data: { transactions: entries.map(publicEntry), page, limit, total, totalPages: Math.ceil(total / limit) } });
});

export const getUsage = ErrorWrapper(async (req, res) => {
  const start = req.query.startDate ? new Date(req.query.startDate) : new Date(new Date().getFullYear(), new Date().getMonth(), 1);
  const end = req.query.endDate ? new Date(req.query.endDate) : new Date();
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) throw new ErrorHandler(400, 'Invalid usage date range.');
  end.setHours(23, 59, 59, 999);
  const rows = await CallLog.find({ ...ownerMatch(ownerId(req)), created_at: { $gte: start, $lte: end }, cost_inr: { $gt: 0 } })
    .sort({ created_at: -1 }).limit(100).select('_id created_at phone_number agentDisplayName agent_name billable_minutes cost_inr voice_tier status').lean();
  res.json({ success: true, data: { usage: rows, startDate: start.toISOString(), endDate: end.toISOString() } });
});

// Per-agent spend rollup for the Usage tab. Same billable source as getUsage
// (call-log display cost), grouped by agent so charts stay consistent
// with the settled-call list. Unanswered/failed calls carry cost 0 and
// are excluded by the cost filter.
const aggregateUsageByAgent = (ownerForms, start, end, limit = 0) =>
  CallLog.aggregate([
    { $match: { owner: { $in: ownerForms }, created_at: { $gte: start, $lte: end }, cost_inr: { $gt: 0 } } },
    { $group: {
      _id: { $ifNull: ['$agentDisplayName', '$agent_name'] },
      calls: { $sum: 1 },
      minutes: { $sum: { $ifNull: ['$billable_minutes', 0] } },
      costInr: { $sum: { $ifNull: ['$cost_inr', 0] } },
    } },
    { $sort: { costInr: -1 } },
    ...(limit > 0 ? [{ $limit: limit }] : []),
  ]).then((rows) => rows.map((r) => ({
    agent: r._id || 'Unknown',
    calls: r.calls,
    minutes: Math.round((r.minutes || 0) * 100) / 100,
    costInr: Math.round((r.costInr || 0) * 100) / 100,
  })));

const parseRange = (query) => {
  const start = query.startDate ? new Date(query.startDate) : new Date(new Date().getFullYear(), new Date().getMonth(), 1);
  const end = query.endDate ? new Date(query.endDate) : new Date();
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) throw new ErrorHandler(400, 'Invalid usage date range.');
  end.setHours(23, 59, 59, 999);
  return { start, end };
};

export const getUsageByAgent = ErrorWrapper(async (req, res) => {
  const { start, end } = parseRange(req.query);
  const owner = ownerId(req);
  const byAgent = await aggregateUsageByAgent([owner, String(owner)], start, end);
  res.json({ success: true, data: { byAgent, startDate: start.toISOString(), endDate: end.toISOString() } });
});

// Overview analytics: burn rate + runway, daily spend series (30d),
// top agents and recent top-ups. Empty data → zeros, never 500s.
export const getAnalyticsOverview = ErrorWrapper(async (req, res) => {
  const owner = ownerId(req);
  const now = new Date();
  const windowStart = new Date(now);
  windowStart.setDate(windowStart.getDate() - 30);
  const [daily, topAgents, recentTopups, wallet] = await Promise.all([
    BillingLedgerEntry.aggregate([
      { $match: { owner, type: 'debit', createdAt: { $gte: windowStart } } },
      { $group: {
        _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'Asia/Calcutta' } },
        paise: { $sum: '$amountPaise' },
      } },
      { $sort: { _id: 1 } },
    ]),
    aggregateUsageByAgent([owner, String(owner)], windowStart, now, 3),
    BillingLedgerEntry.find({ owner, type: 'credit', source: 'payment' }).sort({ createdAt: -1 }).limit(5).lean(),
    walletFor(owner),
  ]);
  const totalBurnPaise = daily.reduce((sum, d) => sum + (d.paise || 0), 0);
  const avgDailyBurnPaise = Math.round(totalBurnPaise / 30);
  res.json({ success: true, data: {
    balance: toMoney(wallet.balancePaise),
    avgDailyBurn: toMoney(avgDailyBurnPaise),
    runwayDays: avgDailyBurnPaise > 0 ? Math.floor(wallet.balancePaise / avgDailyBurnPaise) : null,
    dailySpend: daily.map((d) => ({ date: d._id, ...toMoney(d.paise || 0) })),
    topAgents,
    recentTopups: recentTopups.map((row) => ({
      date: row.createdAt, amount: toMoney(row.amountPaise),
      description: row.description || 'Top-up',
    })),
  } });
});

export const getInvoices = ErrorWrapper(async (req, res) => {
  const rows = await BillingLedgerEntry.find({ owner: ownerId(req), type: 'credit', source: 'payment' }).sort({ createdAt: -1 }).limit(100).lean();
  res.json({ success: true, data: rows.map((row) => ({
    id: row.sourceId, date: row.createdAt, amount: toMoney(row.amountPaise), status: 'paid',
    subtotal: toMoney(row.metadata?.subtotalPaise ?? row.amountPaise),
    gst: toMoney(row.metadata?.gstPaise ?? 0),
    total: toMoney(row.metadata?.chargePaise ?? row.amountPaise),
  })) });
});

export const getPackages = ErrorWrapper(async (req, res) => {
  const pkg = await activePackage();
  const bounds = topupBounds();
  res.json({ success: true, data: { ...pkg, minPaise: bounds.minPaise, maxPaise: bounds.maxPaise } });
});

export const updatePackage = ErrorWrapper(async (req, res) => {
  const allowed = ['label', 'tiers', 'presetsPaise', 'minPaise', 'maxPaise', 'gstRateBps', 'providerTiers', 'lowBalanceThresholdPaise', 'active'];
  const patch = {};
  for (const key of allowed) if (req.body?.[key] !== undefined) patch[key] = req.body[key];
  if (patch.gstRateBps !== undefined && (!Number.isSafeInteger(patch.gstRateBps) || patch.gstRateBps < 0 || patch.gstRateBps > 10000)) {
    throw new ErrorHandler(400, 'GST rate must be 0-10000 basis points.');
  }
  if (patch.tiers !== undefined) {
    const tiers = patch.tiers;
    const keys = new Set();
    const ok = Array.isArray(tiers) && tiers.length > 0 && tiers.every((t) => {
      if (!t || typeof t !== 'object') return false;
      if (!['static', 'value', 'standard', 'premium'].includes(t.tier) || keys.has(t.tier)) return false;
      keys.add(t.tier);
      return typeof t.label === 'string' && t.label.trim().length > 0 && t.label.length <= 40
        && Number.isSafeInteger(t.ratePaisePerMin) && t.ratePaisePerMin > 0;
    });
    if (!ok) throw new ErrorHandler(400, 'tiers must be a non-empty array of {tier: static|value|standard|premium, label, ratePaisePerMin>0} with unique tiers.');
  }
  if (patch.providerTiers !== undefined) {
    const pt = patch.providerTiers;
    const ok = pt && typeof pt === 'object' && ['value', 'standard', 'premium'].every((t) => Array.isArray(pt[t]) && pt[t].every((p) => typeof p === 'string'));
    if (!ok) throw new ErrorHandler(400, 'providerTiers must map value/standard/premium to string arrays.');
  }
  if (patch.lowBalanceThresholdPaise !== undefined && (!Number.isSafeInteger(patch.lowBalanceThresholdPaise) || patch.lowBalanceThresholdPaise < 0)) {
    throw new ErrorHandler(400, 'Low-balance threshold must be a non-negative paise amount.');
  }
  const prev = await BillingPackage.findOne({ key: 'vivcall-inr-1' }).lean();
  const pkg = await BillingPackage.findOneAndUpdate({ key: 'vivcall-inr-1' }, { $set: patch }, { new: true });
  if (!pkg) throw new ErrorHandler(404, 'Billing package not found.');
  // Admin moves the default alert threshold: wallets still on the previous
  // default follow it; explicit per-wallet overrides are left alone.
  if (patch.lowBalanceThresholdPaise !== undefined && prev && prev.lowBalanceThresholdPaise !== patch.lowBalanceThresholdPaise) {
    await BillingWallet.updateMany(
      { lowBalanceThresholdPaise: prev.lowBalanceThresholdPaise ?? 1000 },
      { $set: { lowBalanceThresholdPaise: patch.lowBalanceThresholdPaise } }
    );
  }
  res.json({ success: true, data: pkg });
});

export const getQuote = ErrorWrapper(async (req, res) => {
  const subtotalPaise = Number(req.body?.subtotalPaise);
  const pkg = await activePackage();
  const bounds = topupBounds();
  if (!Number.isSafeInteger(subtotalPaise) || subtotalPaise < bounds.minPaise || (bounds.maxPaise !== null && subtotalPaise > bounds.maxPaise)) {
    throw new ErrorHandler(400, boundsMessage(bounds));
  }
  const gstPaise = Math.round((subtotalPaise * pkg.gstRateBps) / 10000);
  res.json({ success: true, data: {
    subtotal: toMoney(subtotalPaise), gst: toMoney(gstPaise), total: toMoney(subtotalPaise + gstPaise),
    credits: toMoney(subtotalPaise), gstRateBps: pkg.gstRateBps,
  } });
});

export const createOrder = ErrorWrapper(async (req, res) => {
  const subtotalPaise = Number(req.body?.subtotalPaise ?? req.body?.amountPaise);
  const pkg = await activePackage();
  const bounds = topupBounds();
  if (!Number.isSafeInteger(subtotalPaise) || subtotalPaise < bounds.minPaise || (bounds.maxPaise !== null && subtotalPaise > bounds.maxPaise)) {
    throw new ErrorHandler(400, boundsMessage(bounds));
  }
  // GST is computed server-side from the package rate — the client subtotal
  // is validated, never trusted for tax. Customer is charged the total;
  // the wallet is credited the subtotal (1:1 credits).
  const gstPaise = Math.round((subtotalPaise * pkg.gstRateBps) / 10000);
  const chargePaise = subtotalPaise + gstPaise;
  const receipt = `wallet_${ownerId(req)}_${Date.now()}`;
  // Initiation row first: even a provider-side failure leaves a trace in the DB.
  const order = await BillingPaymentOrder.create({ owner: ownerId(req), providerOrderId: `local_${receipt}`, amountPaise: chargePaise, subtotalPaise, gstPaise, chargePaise, creditPaise: subtotalPaise });
  if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
    await markOrderFailed({ _id: order._id }, 'Payments are not configured on this server.');
    throw new ErrorHandler(503, 'Payments are not configured on this server.');
  }
  let result;
  try {
    result = await axios.post('https://api.razorpay.com/v1/orders', { amount: chargePaise, currency: 'INR', receipt }, { auth: { username: process.env.RAZORPAY_KEY_ID, password: process.env.RAZORPAY_KEY_SECRET }, timeout: 15000 });
  } catch (e) {
    // Never leak provider internals/secrets: status code only.
    await markOrderFailed({ _id: order._id }, `Provider order creation failed${e?.response?.status ? ` (provider ${e.response.status})` : ''}.`);
    throw new ErrorHandler(502, 'Payment provider is unreachable. Try again in a bit.');
  }
  await BillingPaymentOrder.updateOne({ _id: order._id }, { $set: { providerOrderId: result.data.id } });
  res.status(201).json({ success: true, data: { orderId: result.data.id, amount: toMoney(chargePaise), subtotal: toMoney(subtotalPaise), gst: toMoney(gstPaise), credits: toMoney(subtotalPaise), keyId: process.env.RAZORPAY_KEY_ID } });
});

const creditOrder = async ({ order, paymentId }) => {
  const session = await mongoose.startSession();
  let resultWallet;
  try {
    await session.withTransaction(async () => {
      const current = await BillingPaymentOrder.findOne({ _id: order._id }).session(session).lean();
      const wallet = await walletFor(order.owner).session(session);
      if (!current || current.status === 'paid') { resultWallet = wallet; return; }
      if (current.status !== 'created') throw new ErrorHandler(409, 'Payment order is not payable.');
      const creditPaise = Number.isSafeInteger(current.creditPaise) ? current.creditPaise : current.amountPaise;
      const updatedWallet = await BillingWallet.findOneAndUpdate(
        { _id: wallet._id },
        { $inc: { balancePaise: creditPaise } },
        { new: true, session }
      );
      await BillingLedgerEntry.create([await chainedEntry(current.owner, {
        owner: current.owner, wallet: wallet._id, type: 'credit', amountPaise: creditPaise,
        balanceAfterPaise: updatedWallet.balancePaise, description: 'Credits added', source: 'payment',
        sourceId: paymentId || current.providerOrderId,
        metadata: { orderId: current.providerOrderId, subtotalPaise: current.subtotalPaise, gstPaise: current.gstPaise, chargePaise: current.chargePaise },
      }, session)], { session });
      await BillingPaymentOrder.updateOne(
        { _id: current._id, status: 'created' },
        { $set: { status: 'paid', providerPaymentId: paymentId || '' } },
        { session }
      );
      resultWallet = updatedWallet;
    });
  } finally {
    await session.endSession();
  }
  return resultWallet;
};

// Failed-payment bookkeeping: failure transitions only ever move
// `created` -> `failed`, never touch a `paid` row.
export const markOrderFailed = async (filter, reason) => BillingPaymentOrder.updateOne(
  { ...filter, status: 'created' },
  { $set: { status: 'failed', failureReason: String(reason || 'Payment failed.').slice(0, 240) } }
);

export const verifyOrder = ErrorWrapper(async (req, res) => {
  const { orderId, paymentId, signature } = req.body || {};
  const order = await BillingPaymentOrder.findOne({ owner: ownerId(req), providerOrderId: orderId });
  if (!order) throw new ErrorHandler(404, 'Payment order not found.');
  const expected = crypto.createHmac('sha256', process.env.RAZORPAY_KEY_SECRET).update(`${orderId}|${paymentId}`).digest('hex');
  const received = Buffer.from(String(signature || ''));
  if (!signature || received.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(expected), received)) {
    // Note the failed attempt but keep the order payable: a single bad
    // signature (retry, malformed client payload) must not brick a legit order.
    // Definitive provider failures use markOrderFailed instead.
    await BillingPaymentOrder.updateOne({ _id: order._id, status: 'created' }, { $set: { failureReason: 'Payment signature is invalid.' } });
    throw new ErrorHandler(400, 'Payment signature is invalid.');
  }
  // Tamper-proofing: snapshot the provider proof on the order itself.
  await BillingPaymentOrder.updateOne({ _id: order._id }, { $set: { providerResponse: { paymentId, signature, verifiedAt: new Date() } } });
  const wallet = await creditOrder({ order, paymentId });
  res.json({ success: true, data: { status: 'paid', balance: toMoney(wallet.balancePaise) } });
});

export const verifyChain = ErrorWrapper(async (req, res) => {
  const owner = req.query.owner || ownerId(req);
  const entries = await BillingLedgerEntry.find({ owner }).sort({ createdAt: 1 }).lean();
  let prev = 'GENESIS';
  for (const e of entries) {
    const recomputed = hashEntry(prev, e);
    if (e.prevHash !== prev || e.entryHash !== recomputed) {
      return res.json({ success: true, data: { ok: false, brokenAt: e._id, checked: entries.length } });
    }
    prev = e.entryHash;
  }
  res.json({ success: true, data: { ok: true, checked: entries.length } });
});

export const razorpayWebhook = ErrorWrapper(async (req, res) => {
  const signature = String(req.headers['x-razorpay-signature'] || '');
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret || !signature) throw new ErrorHandler(401, 'Webhook signature is invalid.');
  const expected = crypto.createHmac('sha256', secret).update(req.rawBody || Buffer.from(JSON.stringify(req.body))).digest('hex');
  if (signature.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) throw new ErrorHandler(401, 'Webhook signature is invalid.');
  const eventId = String(req.headers['x-razorpay-event-id'] || crypto.createHash('sha256').update(req.rawBody || Buffer.from(JSON.stringify(req.body))).digest('hex'));
  const event = await BillingWebhookEvent.create({ providerEventId: eventId, event: req.body?.event || 'unknown', payload: req.body }).catch((err) => err?.code === 11000 ? null : Promise.reject(err));
  if (!event) return res.json({ success: true, duplicate: true });
  const payment = req.body?.payload?.payment?.entity;
  if (payment?.order_id) {
    const order = await BillingPaymentOrder.findOne({ providerOrderId: payment.order_id });
    if (order && req.body.event === 'payment.captured') await creditOrder({ order, paymentId: payment.id });
    if (order && req.body.event === 'payment.failed') {
      await markOrderFailed({ _id: order._id }, payment.error_description || payment.error_code || 'Payment failed at provider.');
    }
  }
  await BillingWebhookEvent.updateOne({ _id: event._id }, { $set: { processedAt: new Date() } });
  res.json({ success: true });
});

export const getGstProfile = ErrorWrapper(async (req, res) => { const wallet = await walletFor(ownerId(req)); res.json({ success: true, data: wallet.gstProfile }); });
export const updateGstProfile = ErrorWrapper(async (req, res) => {
  const allowed = ['legalName', 'gstin', 'billingEmail', 'address'];
  const profile = Object.fromEntries(allowed.map((key) => [key, String(req.body?.[key] || '').trim()]));
  if (profile.gstin && !/^[0-9A-Z]{15}$/.test(profile.gstin)) throw new ErrorHandler(400, 'GSTIN must contain 15 letters and numbers.');
  const wallet = await BillingWallet.findOneAndUpdate({ owner: ownerId(req) }, { $set: Object.fromEntries(allowed.map((key) => [`gstProfile.${key}`, profile[key]])) }, { upsert: true, new: true });
  res.json({ success: true, data: wallet.gstProfile });
});
