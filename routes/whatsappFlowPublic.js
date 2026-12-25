import express from 'express';
import { flowDataExchange } from '../controllers/whatsappFlowController.js';
import { internalServiceLimiter } from '../middleware/rateLimiter.js';
const router = express.Router();
router.use(internalServiceLimiter);
router.post('/data-exchange/:tenantId', flowDataExchange);
export default router;
