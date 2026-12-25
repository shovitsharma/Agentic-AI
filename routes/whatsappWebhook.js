import express from 'express';
import { verifyWebhook, receiveWebhook } from '../controllers/whatsappController.js';
import { receiveWebsiteLead } from '../services/whatsappAutoReplyService.js';
import { internalServiceLimiter } from '../middleware/rateLimiter.js';

const router = express.Router();
router.use(internalServiceLimiter);
router.get('/', verifyWebhook);
router.post('/', receiveWebhook);
router.post('/website-lead', receiveWebsiteLead);

export default router;
