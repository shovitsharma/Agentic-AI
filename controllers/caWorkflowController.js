import mongoose from 'mongoose';
import CaWorkflow from '../models/CaWorkflow.js';
import CaWorkflowRun from '../models/CaWorkflowRun.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import { caWorkflowQueue } from '../config/queue.js';
import { auditCa } from '../services/caAudit.js';
import { normalizeWorkflowInput, workflowNextRunAt } from '../services/caWorkflows.js';

const validId = (id) => {
  if (!mongoose.isValidObjectId(id)) throw new ErrorHandler(400, 'Invalid record ID');
  return id;
};

const serialize = (row) => ({
  _id: row._id,
  name: row.name,
  trigger: row.trigger,
  conditions: {
    stages: row.conditions?.stages || [],
    services: row.conditions?.services || [],
    minPendingDocs: row.conditions?.minPendingDocs ?? 1,
  },
  actions: (row.actions || []).map((action) => ({
    type: action.type === 'notify' ? 'notify_staff' : action.type,
    recipient: action.recipient,
    message: action.message || '',
    title: action.title || '',
    dueInHours: action.dueInHours ?? 24,
  })),
  schedule: {
    everyMinutes: row.schedule?.everyMinutes ?? 24 * 60,
    nextRunAt: row.schedule?.nextRunAt || null,
    lastRunAt: row.schedule?.lastRunAt || null,
  },
  enabled: row.enabled,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

const findWorkflow = async (req) => {
  const row = await CaWorkflow.findOne({
    _id: validId(req.params.id),
    owner: req.caOwner,
    archivedAt: null,
  });
  if (!row) throw new ErrorHandler(404, 'Workflow not found');
  return row;
};

const applyInput = (row, parsed) => {
  row.name = parsed.name;
  row.trigger = parsed.trigger;
  row.conditions = parsed.conditions;
  row.actions = parsed.actions;
  row.schedule = row.schedule || {};
  row.schedule.everyMinutes = parsed.schedule.everyMinutes;
  row.enabled = parsed.enabled;
};

export const listWorkflows = async (req, res) => {
  const workflows = await CaWorkflow.find({ owner: req.caOwner, archivedAt: null })
    .sort({ createdAt: -1 })
    .limit(100)
    .lean();
  res.json({ success: true, data: { workflows: workflows.map(serialize) } });
};

export const createWorkflow = async (req, res) => {
  const parsed = normalizeWorkflowInput(req.body || {});
  if (!parsed.ok) throw new ErrorHandler(400, parsed.error);

  const row = new CaWorkflow({ owner: req.caOwner, createdBy: req.user?._id || null });
  applyInput(row, parsed.workflow);
  await row.save();

  await auditCa(req, 'workflow.create', 'workflow', row._id, {
    name: row.name,
    trigger: row.trigger,
    enabled: row.enabled,
  });
  res.status(201).json({ success: true, data: serialize(row) });
};

export const updateWorkflow = async (req, res) => {
  const row = await findWorkflow(req);
  const parsed = normalizeWorkflowInput(req.body || {}, row);
  if (!parsed.ok) throw new ErrorHandler(400, parsed.error);

  applyInput(row, parsed.workflow);
  await row.save();

  await auditCa(req, 'workflow.update', 'workflow', row._id, {
    name: row.name,
    enabled: row.enabled,
  });
  res.json({ success: true, data: serialize(row) });
};

export const archiveWorkflow = async (req, res) => {
  const row = await findWorkflow(req);
  row.archivedAt = new Date();
  row.enabled = false;
  await row.save();

  await auditCa(req, 'workflow.archive', 'workflow', row._id, { name: row.name });
  res.json({ success: true, data: { archived: true } });
};

export const runWorkflow = async (req, res) => {
  const row = await findWorkflow(req);
  if (!row.enabled) throw new ErrorHandler(400, 'Enable the workflow before running it.');

  const job = await caWorkflowQueue.add('run', {
    workflowId: String(row._id),
    owner: String(row.owner),
    trigger: row.trigger,
    source: 'manual',
  }, {
    jobId: `ca-workflow-manual:${row._id}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
    attempts: 3,
    backoff: { type: 'exponential', delay: 5000 },
    removeOnComplete: 100,
    removeOnFail: 200,
  });

  await CaWorkflow.updateOne(
    { _id: row._id },
    { $set: { 'schedule.nextRunAt': workflowNextRunAt(new Date(), row.schedule.everyMinutes) } },
  );

  await auditCa(req, 'workflow.run', 'workflow', row._id, { name: row.name, jobId: job.id, source: 'manual' });
  res.status(202).json({ success: true, data: { jobId: job.id, workflow: serialize(row) } });
};

export const retryWorkflowRun = async (req, res) => {
  const workflow = await findWorkflow(req);
  const run = await CaWorkflowRun.findOne({
    _id: validId(req.params.runId),
    owner: req.caOwner,
    workflow: workflow._id,
  });
  if (!run) throw new ErrorHandler(404, 'Run not found');
  if (run.status !== 'failed') throw new ErrorHandler(409, 'Only a failed run can be retried.');
  if (!workflow.enabled) throw new ErrorHandler(400, 'Enable the workflow before retrying a run.');

  const job = await caWorkflowQueue.add('run', {
    workflowId: String(workflow._id),
    owner: String(workflow.owner),
    trigger: workflow.trigger,
    source: 'manual',
    slot: run.slot ?? undefined,
    retryOf: String(run._id),
  }, {
    jobId: `ca-workflow-retry:${run._id}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
    attempts: 3,
    backoff: { type: 'exponential', delay: 5000 },
    removeOnComplete: 100,
    removeOnFail: 200,
  });

  await auditCa(req, 'workflow.retry', 'workflow', workflow._id, {
    name: workflow.name,
    runId: String(run._id),
    jobId: job.id,
  });
  res.status(202).json({ success: true, data: { jobId: job.id, retriedRunId: run._id } });
};

export const listWorkflowRuns = async (req, res) => {
  const row = await findWorkflow(req);
  const runs = await CaWorkflowRun.find({ owner: req.caOwner, workflow: row._id })
    .sort({ createdAt: -1 })
    .limit(50)
    .lean();

  res.json({
    success: true,
    data: {
      runs: runs.map((run) => ({
        _id: run._id,
        jobId: run.jobId,
        source: run.source,
        status: run.status,
        attempts: run.attempts,
        slot: run.slot,
        retryOf: run.retryOf,
        lastError: run.lastError || '',
        result: run.result,
        startedAt: run.startedAt,
        lastAttemptAt: run.lastAttemptAt,
        finishedAt: run.finishedAt,
      })),
      summary: {
        completed: runs.filter((run) => run.status === 'completed').length,
        failed: runs.filter((run) => run.status === 'failed').length,
        running: runs.filter((run) => run.status === 'running').length,
      },
    },
  });
};
