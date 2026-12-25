import express from 'express';
import verifyJWT from '../middleware/verifyJWT.js';
import { teachSplit, teachConfirm, getRules, sandboxChat, saveFacts, listGaps, mineGaps, dismissGap } from '../controllers/trainController.js';

const router = express.Router();

router.use(verifyJWT);

router.get('/:flowId/rules', getRules);
router.post('/:flowId/teach', teachSplit);
router.post('/:flowId/chat', sandboxChat);
router.post('/:flowId/teach/confirm', teachConfirm);
router.post('/:flowId/facts', saveFacts);
router.get('/:flowId/gaps', listGaps);
router.post('/:flowId/gaps/mine', mineGaps);
router.post('/:flowId/gaps/:gapId/dismiss', dismissGap);

export default router;
