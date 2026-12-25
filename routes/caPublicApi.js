import express from 'express';
import ErrorWrapper from '../errors/ErrorWrapper.js';
import caApiKey, { requireCaApiScope } from '../middleware/caApiKey.js';
import { getApiClient, listApiClientDocuments, listApiClients, listApiInvoices } from '../controllers/caPublicApiController.js';

const router = express.Router();
router.use(caApiKey);
router.get('/clients', requireCaApiScope('clients.read'), ErrorWrapper(listApiClients));
router.get('/clients/:id', requireCaApiScope('clients.read'), ErrorWrapper(getApiClient));
router.get('/clients/:id/documents', requireCaApiScope('documents.read'), ErrorWrapper(listApiClientDocuments));
router.get('/invoices', requireCaApiScope('invoices.read'), ErrorWrapper(listApiInvoices));

export default router;
