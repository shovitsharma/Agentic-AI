import express from 'express';
import multer from 'multer';
import rateLimit from 'express-rate-limit';
import ErrorWrapper from '../errors/ErrorWrapper.js';
import caPortalAuth from '../middleware/caPortalAuth.js';
import { getPortalMe, listMyPortalSessions, logoutPortal, requestPortalLink, revokeMyPortalSession, verifyPortalLink } from '../controllers/caPortalAuthController.js';
import { createPortalPaymentOption, downloadPortalDocument, getPortalInvoice, getPortalProfile, listPortalDocuments, listPortalInvoices, listPortalNotifications, listPortalPayments, listPortalProposals, listPortalReceipts, listPortalRequests, respondPortalProposal, updatePortalProfile, uploadPortalDocument } from '../controllers/caPortalController.js';
import { MAX_CA_DOC_BYTES } from '../services/caStorage.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import { createPortalPrivacyRequest, downloadPortalDataExport, getPortalPrivacyInfo, listPortalPrivacyRequests } from '../controllers/caPrivacyController.js';

const router = express.Router();
const requestLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 5, standardHeaders: true, legacyHeaders: false });
const verifyLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false });
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_CA_DOC_BYTES, files: 1 } });
const uploadPortalFile = (req, res, next) => upload.single('file')(req, res, (error) => {
  if (!error) return next();
  const tooLarge = error.code === 'LIMIT_FILE_SIZE';
  return next(new ErrorHandler(tooLarge ? 413 : 400, tooLarge ? 'Files must be 15 MB or smaller' : 'Upload a single client document'));
});

router.post('/auth/request-link', requestLimiter, ErrorWrapper(requestPortalLink));
router.post('/auth/verify', verifyLimiter, ErrorWrapper(verifyPortalLink));
router.use(caPortalAuth);
router.get('/auth/me', ErrorWrapper(getPortalMe));
router.post('/auth/logout', ErrorWrapper(logoutPortal));
router.get('/auth/sessions', ErrorWrapper(listMyPortalSessions));
router.delete('/auth/sessions/:id', ErrorWrapper(revokeMyPortalSession));
router.get('/profile', ErrorWrapper(getPortalProfile));
router.get('/privacy', ErrorWrapper(getPortalPrivacyInfo));
router.get('/privacy/requests', ErrorWrapper(listPortalPrivacyRequests));
router.post('/privacy/requests', ErrorWrapper(createPortalPrivacyRequest));
router.get('/privacy/export', ErrorWrapper(downloadPortalDataExport));
router.patch('/profile', ErrorWrapper(updatePortalProfile));
router.get('/documents', ErrorWrapper(listPortalDocuments));
router.post('/documents', uploadPortalFile, ErrorWrapper(uploadPortalDocument));
router.get('/documents/:docId/download', ErrorWrapper(downloadPortalDocument));
router.get('/requests', ErrorWrapper(listPortalRequests));
router.get('/invoices', ErrorWrapper(listPortalInvoices));
router.get('/invoices/:id', ErrorWrapper(getPortalInvoice));
router.get('/invoices/:id/payments', ErrorWrapper(listPortalPayments));
router.post('/invoices/:id/payments', ErrorWrapper(createPortalPaymentOption));
router.get('/invoices/:id/receipts', ErrorWrapper(listPortalReceipts));
router.get('/proposals', ErrorWrapper(listPortalProposals));
router.post('/proposals/:id/respond', ErrorWrapper(respondPortalProposal));
router.get('/notifications', ErrorWrapper(listPortalNotifications));

export default router;
