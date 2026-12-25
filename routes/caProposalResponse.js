import express from 'express';
import rateLimit from 'express-rate-limit';
import ErrorWrapper from '../errors/ErrorWrapper.js';
import { getPublicProposal, respondPublicProposal } from '../controllers/caProposalResponseController.js';

const router = express.Router();
const limiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false });
router.get('/:token', limiter, ErrorWrapper(getPublicProposal));
router.post('/:token/respond', limiter, ErrorWrapper(respondPublicProposal));

export default router;
