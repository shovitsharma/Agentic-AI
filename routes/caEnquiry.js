import express from 'express';
import ErrorWrapper from '../errors/ErrorWrapper.js';
import { publicEnquiryLimiter } from '../middleware/rateLimiter.js';
import { createPublicEnquiry } from '../controllers/caLeadController.js';

const router = express.Router();

router.post('/', publicEnquiryLimiter, ErrorWrapper(createPublicEnquiry));

export default router;
