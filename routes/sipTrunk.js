import express from 'express';
const router = express.Router();

import { createSipTrunk, getSipTrunks, provisionPlivoTrunk } from '../controllers/sipTrunkController.js';
import verifyJWT from '../middleware/verifyJWT.js';
import requireAdmin from '../middleware/requireAdmin.js';

router.use(verifyJWT);


router.get('/', getSipTrunks);
router.post('/create-trunks', ...requireAdmin, createSipTrunk);
router.post('/plivo/provision', ...requireAdmin, provisionPlivoTrunk);

export default router;
