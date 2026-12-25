import express from 'express';
import { createCampaign, getCampaigns,updateCampaign,deleteCampaign,getAllCampaigns, getCampaignById } from '../controllers/campaignController.js';
import verifyJWT from '../middleware/verifyJWT.js';

const router = express.Router();


router.use(verifyJWT);

router.post('/', createCampaign);
router.get('/', getCampaigns);
router.get('/allCampaigns', getAllCampaigns);
router.patch('/:campaignId', updateCampaign);
router.delete('/:campaignId', deleteCampaign);
router.get('/:campaignId', getCampaignById);



export default router;
