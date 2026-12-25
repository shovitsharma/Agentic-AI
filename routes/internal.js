import express from 'express';
import multer from 'multer';
import serviceAuth from '../middleware/serviceAuth.js';
import {
    createInternalCall,
    provisionUser,
    getCampaignAgent,
    listCampaigns,
    updateCampaignConfig,
    getSipTrunkByEmail,
    checkDnc,
    getInternalRecording
} from '../controllers/internalController.js';
import { cloneVoiceInternal, listVoicesInternal } from '../controllers/voiceCloneController.js';
import { internalServiceLimiter } from '../middleware/rateLimiter.js';
import { reconcileUsage } from '../controllers/billingController.js';
import { tickCallUsage } from '../controllers/billingController.js';
import { ingestMirroredWebhook } from '../controllers/whatsappController.js';

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 20 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        if (/^audio\//.test(file.mimetype)) return cb(null, true);
        cb(new Error('Only audio files are allowed'));
    }
});

const router = express.Router();
router.use(internalServiceLimiter);
router.use(serviceAuth);

router.post('/ai-call', createInternalCall);
router.post('/provision-user', provisionUser);
router.get('/campaigns', listCampaigns);
router.get('/campaign/:id/agent', getCampaignAgent);
router.patch('/campaign/:id/config', updateCampaignConfig);
router.get('/sip-trunk', getSipTrunkByEmail);
router.get('/dnc/check', checkDnc);
router.get('/recording/file/:campaign_name/:agent_id/:called_from/:filename', getInternalRecording);
router.post('/voices/clone', upload.single('file'), cloneVoiceInternal);
router.get('/voices/list', listVoicesInternal);
router.post('/billing/reconcile', async (req, res, next) => {
    try { res.json({ success: true, data: { settled: await reconcileUsage() } }); }
    catch (error) { next(error); }
});
router.post('/billing/tick', tickCallUsage);
router.post('/whatsapp/webhook/mirror', ingestMirroredWebhook);

export default router;
