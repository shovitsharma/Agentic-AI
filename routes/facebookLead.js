import express from 'express';
import verifyJWT from '../middleware/verifyJWT.js';
import {
  getFacebookAuthUrl,
  handleFacebookCallback,
  selectFacebookPage,
  listFacebookConnections,
  disconnectFacebookLeadAds,
  setFacebookDefaultFlow,
  listFacebookPages,
  listFacebookForms,
  listFacebookAds,
  listFacebookMappings,
  upsertFacebookMapping,
  deleteFacebookMapping,
  getFacebookLeadStatus,
  connectFacebookLeadAds,
  verifyFacebookLeadWebhook,
  receiveFacebookLeadWebhook,
  listFacebookLeadEvents,
  getFacebookLeadSummary,
  retryFacebookLeadEvent,
  getFbLeadMetrics,
  getCallingStatus,
  setCallingPaused,
} from '../controllers/facebookLeadController.js';

const router = express.Router();

// Public: Meta webhook + OAuth callback.
router.get('/webhook', verifyFacebookLeadWebhook);
router.post('/webhook', receiveFacebookLeadWebhook);
router.get('/callback', handleFacebookCallback);
// Public via signed oauth_session (the popup has no login JWT): the session
// binds owner + pages and expires in 15 minutes.
router.post('/select-page', selectFacebookPage);

router.use(verifyJWT);

router.get('/auth-url', getFacebookAuthUrl);
router.get('/connections', listFacebookConnections);
router.delete('/connections/:connectionId', disconnectFacebookLeadAds);
router.post('/connections/:connectionId/default-flow', setFacebookDefaultFlow);
router.get('/pages', listFacebookPages);
router.get('/forms', listFacebookForms);
router.get('/ads', listFacebookAds);
router.get('/mappings', listFacebookMappings);
router.post('/mappings', upsertFacebookMapping);
router.delete('/mappings/:mappingId', deleteFacebookMapping);
router.get('/events', listFacebookLeadEvents);
router.get('/summary', getFacebookLeadSummary);
router.post('/events/:eventId/retry', retryFacebookLeadEvent);
router.get('/metrics', getFbLeadMetrics);
router.get('/calling-status', getCallingStatus);
router.post('/calling-paused', setCallingPaused);
// Legacy per-employee endpoints (token setup retired in favour of Facebook Login).
router.get('/:flowId', getFacebookLeadStatus);
router.post('/:flowId', connectFacebookLeadAds);

export default router;
