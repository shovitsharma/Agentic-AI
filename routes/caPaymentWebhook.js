import express from 'express';
import ErrorWrapper from '../errors/ErrorWrapper.js';
import { caPaymentWebhook } from '../controllers/caPaymentWebhookController.js';

const router = express.Router();
router.post('/', ErrorWrapper(caPaymentWebhook));

export default router;
