// Durable CA workflow worker. Scans find due workflows, then one job per run
// executes the actions; each attempt updates its CaWorkflowRun record.
import CaWorkflow from '../models/CaWorkflow.js';
import CaWorkflowRun from '../models/CaWorkflowRun.js';
import { caWorkflowQueue } from '../config/queue.js';
import { workflowSlot } from '../services/caWorkflows.js';
import {
  executeWorkflow,
  finishWorkflowRun,
  recordWorkflowAttempt,
  scanDueWorkflows,
} from '../services/caWorkflowEngine.js';
import { incrementJobCounter } from '../utils/metrics.js';
import { logger } from '../utils/logger.js';

caWorkflowQueue.process('scan', 1, async () => scanDueWorkflows());

caWorkflowQueue.process('run', 2, async (job) => {
  const run = await recordWorkflowAttempt(job);
  try {
    const workflow = await CaWorkflow.findOne({
      _id: job.data?.workflowId,
      owner: job.data?.owner,
      archivedAt: null,
    });
    if (!workflow) throw new Error('Workflow not found');
    if (!workflow.enabled) {
      const skipped = { skipped: 'disabled' };
      await finishWorkflowRun(run._id, 'completed', { result: skipped });
      return skipped;
    }

    const slot = job.data?.slot ?? workflowSlot(Date.now(), workflow.schedule?.everyMinutes);
    if (run.slot !== slot) await CaWorkflowRun.updateOne({ _id: run._id }, { $set: { slot } });
    const result = await executeWorkflow({ workflow, slot });
    await CaWorkflow.updateOne({ _id: workflow._id }, { $set: { 'schedule.lastRunAt': new Date() } });
    await finishWorkflowRun(run._id, 'completed', { result });
    incrementJobCounter('caWorkflows', 'completed');
    return result;
  } catch (error) {
    await finishWorkflowRun(run._id, 'failed', { error: error?.message || String(error) });
    incrementJobCounter('caWorkflows', 'failed');
    throw error;
  }
});

caWorkflowQueue.on('failed', (job, error) => {
  logger.error('ca_workflow_job_failed', {
    queue: 'caWorkflows',
    jobId: job?.id ?? null,
    jobName: job?.name ?? null,
    workflowId: job?.data?.workflowId ?? null,
    error: error?.message || String(error),
  });
});

export default caWorkflowQueue;
