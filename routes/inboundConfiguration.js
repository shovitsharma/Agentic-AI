import express from 'express';
const router = express.Router();

import { createInboundTrunk, createDispatchRule, startInbound, stopInbound, getAvailableInboundTrunks, resumeInboundTrunks, deleteInboundDispatch } from '../controllers/inboundConfigurationController.js';
import verifyJWT from '../middleware/verifyJWT.js';
import ErrorWrapper from '../errors/ErrorWrapper.js';

router.use(verifyJWT);

router.post('/create', ErrorWrapper(createInboundTrunk));
router.post('/dispatch-rule/create', ErrorWrapper(createDispatchRule));
router.post('/start', ErrorWrapper(startInbound));
router.get('/get-active-inbound-trunks', ErrorWrapper(getAvailableInboundTrunks));
router.post('/stop-inbound-trunk', ErrorWrapper(stopInbound));
router.get('/resume-inbound-trunks', ErrorWrapper(resumeInboundTrunks));
router.get('/delete-inbound-dispatch', ErrorWrapper(deleteInboundDispatch));
router.post('/resume-inbound-trunks', ErrorWrapper(resumeInboundTrunks));
router.post('/delete-inbound-dispatch', ErrorWrapper(deleteInboundDispatch));

export default router;
