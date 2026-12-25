import express from 'express';
import verifyJWT from '../middleware/verifyJWT.js';
import { getMetaWhatsAppStatus, connectMetaWhatsApp, disconnectMetaWhatsApp } from '../controllers/metaWhatsAppController.js';

const router = express.Router();
router.use(verifyJWT);
router.get('/:flowId', getMetaWhatsAppStatus);
router.post('/:flowId', connectMetaWhatsApp);
router.delete('/:flowId', disconnectMetaWhatsApp);

export default router;
