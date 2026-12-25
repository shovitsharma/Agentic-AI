import express from 'express';
import verifyJWT from '../middleware/verifyJWT.js';
import {
  getProblemSummary,
  getProblemPeople,
  getProblemCampaigns,
  getProblemCall,
  getCampaignSummary,
} from '../controllers/problemController.js';

const router = express.Router();
router.use(verifyJWT);

router.get('/summary', getProblemSummary);
router.get('/campaign-summary', getCampaignSummary);
router.get('/people', getProblemPeople);
router.get('/campaigns', getProblemCampaigns);
router.get('/calls/:callId', getProblemCall);

export default router;
