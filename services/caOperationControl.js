import CaOperation from '../models/CaOperation.js';
import CaOperationExecution from '../models/CaOperationExecution.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import { caOperationQueue } from '../config/queue.js';
import { auditCa } from './caAudit.js';
import { publishOperationEvent } from './caOperationEngine.js';
import { computeStaggerMs } from './caOperations.js';

// Single source of truth for pausing, resuming and stopping an operation.
// Used by the Operations page buttons (controller) AND the Operations Assistant,
// so both do exactly the same thing, including stopping the individual client tasks,
// recording the activity, and writing the audit trail.
//
// `ctx` is anything shaped like an Express request: { caOwner, user, ip, headers }.

export const enqueueExecution = async (execution, jobKey = 'activation') => {
  const delay = Math.max(0, new Date(execution.nextEligibleAt || Date.now()).getTime() - Date.now()) + 500;
  try {
    await caOperationQueue.add('execute', { executionId: String(execution._id) }, {
      jobId: `ca-operation-${jobKey}:${execution._id}`,
      delay,
      attempts: 2,
      backoff: { type: 'exponential', delay: 15000 },
      removeOnComplete: 200,
      removeOnFail: 500,
    });
  } catch (error) {
    // The durable scanner recovers the execution if Redis is briefly unavailable.
    console.error('[CA] operation activation enqueue failed:', error.message);
  }
};

export const pauseOperationRow = async (ctx, row) => {
  if (row.status !== 'active') throw new ErrorHandler(409, 'Only an active operation can be paused');
  const now = new Date();
  await CaOperation.updateOne({ _id: row._id, status: 'active' }, { $set: { status: 'paused', pausedAt: now } });
  await CaOperationExecution.updateMany({ owner: ctx.caOwner, operation: row._id, status: { $in: ['ready', 'active', 'waiting'] } }, { $set: { status: 'paused', stopReason: 'Paused by staff' }, $unset: { processingUntil: 1 } });
  await publishOperationEvent({ owner: ctx.caOwner, operation: row._id, type: 'operation.paused', source: 'staff', eventKey: `operation:${row._id}:paused:${now.getTime()}`, payload: { actorId: ctx.user?._id || null } });
  await auditCa(ctx, 'operation.pause', 'operation', row._id, {});
};

export const resumeOperationRow = async (ctx, row) => {
  if (row.status !== 'paused') throw new ErrorHandler(409, 'Only a paused operation can be resumed');
  const now = new Date();
  await CaOperation.updateOne({ _id: row._id, status: 'paused' }, { $set: { status: 'active', 'schedule.nextRunAt': now }, $unset: { pausedAt: 1 } });
  await CaOperationExecution.updateMany({ owner: ctx.caOwner, operation: row._id, status: 'paused' }, { $set: { status: 'waiting', lastError: '' }, $unset: { processingUntil: 1, stopReason: 1 } });
  const executions = await CaOperationExecution.find({ owner: ctx.caOwner, operation: row._id, status: 'waiting' })
    .sort({ createdAt: 1 })
    .select('_id slotOffsetMs')
    .lean();
  const staggerMs = computeStaggerMs({ intervalMinutes: row.schedule?.intervalMinutes, count: executions.length });
  const needsStagger = executions.every((execution) => !Number(execution.slotOffsetMs));
  const windows = executions.map((execution, index) => ({
    execution,
    offsetMs: needsStagger ? index * staggerMs : Number(execution.slotOffsetMs || 0),
  }));
  if (windows.length) {
    await CaOperationExecution.bulkWrite(windows.map(({ execution, offsetMs }) => ({
      updateOne: {
        filter: { _id: execution._id },
        update: { $set: { nextEligibleAt: new Date(now.getTime() + offsetMs), slotOffsetMs: offsetMs } },
      },
    })), { ordered: false });
    await Promise.all(windows.map(({ execution, offsetMs }) => enqueueExecution(
      { _id: execution._id, nextEligibleAt: new Date(now.getTime() + offsetMs) },
      `resume-${now.getTime()}`,
    )));
  }
  await publishOperationEvent({ owner: ctx.caOwner, operation: row._id, type: 'operation.resumed', source: 'staff', eventKey: `operation:${row._id}:resumed:${now.getTime()}`, payload: { actorId: ctx.user?._id || null } });
  await auditCa(ctx, 'operation.resume', 'operation', row._id, {});
};

export const stopOperationRow = async (ctx, row, rawReason) => {
  if (row.status === 'stopped') throw new ErrorHandler(409, 'This operation is already stopped');
  const reason = String(rawReason || 'Stopped by staff').trim().slice(0, 240);
  const now = new Date();
  await CaOperation.updateOne({ _id: row._id, owner: ctx.caOwner, status: { $ne: 'stopped' } }, { $set: { status: 'stopped', stoppedAt: now, stopReason: reason } });
  await CaOperationExecution.updateMany({ owner: ctx.caOwner, operation: row._id, status: { $nin: ['completed', 'cancelled'] } }, { $set: { status: 'cancelled', stoppedAt: now, stopReason: reason }, $unset: { processingUntil: 1 } });
  await publishOperationEvent({ owner: ctx.caOwner, operation: row._id, type: 'operation.stopped', source: 'staff', eventKey: `operation:${row._id}:stopped:${now.getTime()}`, payload: { actorId: ctx.user?._id || null, reason } });
  await auditCa(ctx, 'operation.stop', 'operation', row._id, { reason });
};
