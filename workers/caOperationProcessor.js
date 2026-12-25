// Durable autonomous-operation worker. Every external action is claimed through
// an operation attempt and is rechecked against current client and workspace
// policy before the provider call.
import { caOperationQueue } from '../config/queue.js';
import { executeOperation, scanDueOperations } from '../services/caOperationEngine.js';
import { incrementJobCounter } from '../utils/metrics.js';
import { logger } from '../utils/logger.js';

caOperationQueue.process('scan', 1, async () => scanDueOperations());

caOperationQueue.process('execute', 5, async (job) => {
  const executionId = job.data?.executionId;
  if (!executionId) throw new Error('Operation job is missing an execution');
  try {
    const result = await executeOperation(executionId);
    incrementJobCounter('caOperations', 'completed');
    return result;
  } catch (error) {
    incrementJobCounter('caOperations', 'failed');
    throw error;
  }
});

caOperationQueue.on('failed', (job, error) => {
  logger.error('ca_operation_job_failed', {
    queue: 'caOperations',
    jobId: job?.id ?? null,
    executionId: job?.data?.executionId ?? null,
    error: error?.message || String(error),
  });
});

export default caOperationQueue;
