import express from 'express';
import batchCallController from '../controllers/batchCallController.js';
import upload from '../middleware/batchCallUpload.js';
import verifyJWT from "../middleware/verifyJWT.js";
import requireAdmin from "../middleware/requireAdmin.js";

const router = express.Router();

router.get('/debug/queue-status', verifyJWT, batchCallController.getQueueStatus);
router.post('/force-process', requireAdmin, batchCallController.forceProcessJobs);
router.post('/debug/nuclear-clean', requireAdmin, batchCallController.nuclearCleanQueue);

router.post('/pause', verifyJWT, batchCallController.pauseBatchCall);
router.post('/resume', verifyJWT, batchCallController.resumeBatchCall);
router.post('/stop', verifyJWT, batchCallController.stopBatchCall);

router.delete('/db/scheduled/:batchCallId', verifyJWT, batchCallController.cancelScheduledBatchCall);
router.put('/db/scheduled/:batchCallId', verifyJWT, batchCallController.editScheduledBatchCall);

router.get('/db/sessions/active', verifyJWT, batchCallController.getActiveBatchSessions);
router.get('/db/sessions/failed', verifyJWT, batchCallController.getFailedAndCancelledBatchSessions);
router.get('/db/sessions/completed', verifyJWT, batchCallController.getCompletedBatchSessions);
router.get('/db/contacts/:batchCallId', verifyJWT, batchCallController.getContactsByBatch);
router.get('/db/sessions/:id', verifyJWT, batchCallController.getBatchSessionById);
router.get('/db/sessions', verifyJWT, batchCallController.getAllBatchSessions);
router.get('/db/scheduled', verifyJWT, batchCallController.getScheduledBatchCalls);
router.get('/db/summary/:batchCallId', verifyJWT, batchCallController.getBatchSummary);
router.get('/db/counts/:batchCallId', verifyJWT, batchCallController.getBatchCounts);
router.get('/db/calls/:batchCallId', verifyJWT, batchCallController.getBatchCalls);
router.post('/db/retry/:batchCallId', verifyJWT, batchCallController.retryFailedBatch);

router.post('/', verifyJWT, upload.array('documents'), batchCallController.createBatchCall);

export default router;