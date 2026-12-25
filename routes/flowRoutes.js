import express from 'express';
import { createOrUpdateWorkflow, createStaticWorkflow, renameWorkflow, getAllWorkflows, getWorkflowById, deleteWorkflow, disconnectFromRoom,compileFlow, bindFlowNumber, unbindFlowNumber, getDraftStatus, setSmartCallbacks, setPaused, updateStaticFlow } from '../controllers/flowController.js';
import verifyJWT from '../middleware/verifyJWT.js';

const router = express.Router();

router.post('/createFlow', verifyJWT, createOrUpdateWorkflow);
router.post('/create-static', verifyJWT, createStaticWorkflow);
router.put('/:agentId/name', verifyJWT, renameWorkflow);
router.post('/getAllWorkflows', verifyJWT, getAllWorkflows);
router.post('/getWorkflowById', verifyJWT, getWorkflowById);
router.post('/deleteWorkflow', verifyJWT, deleteWorkflow);
router.post('/disconnect', verifyJWT, disconnectFromRoom);
router.post('/compile', verifyJWT, compileFlow);
router.post('/bindNumber', verifyJWT, bindFlowNumber);
router.post('/unbindNumber', verifyJWT, unbindFlowNumber);
router.post('/draft-status', verifyJWT, getDraftStatus);
router.post('/smart-callbacks', verifyJWT, setSmartCallbacks);
router.post('/set-paused', verifyJWT, setPaused);
router.put('/:agentId/static-flow', verifyJWT, updateStaticFlow);

export default router;
