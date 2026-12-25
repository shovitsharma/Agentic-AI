import express from 'express';
import verifyJWT from '../middleware/verifyJWT.js';
import { createCall } from '../controllers/telephonyController.js';

const router = express.Router();
router.use(verifyJWT);
router.post('/start-call', createCall);

export default router;
