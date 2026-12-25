import express from 'express';
import verifyJWT from '../middleware/verifyJWT.js';
import { listConsents } from '../controllers/consentController.js';
import ErrorWrapper from '../errors/ErrorWrapper.js';

const router = express.Router();

router.use(verifyJWT);

router.get('/', ErrorWrapper(listConsents));

export default router;
