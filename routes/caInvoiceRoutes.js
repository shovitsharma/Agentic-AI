import express from 'express';
import * as caInvoiceController from '../controllers/caInvoiceController.js';

const router = express.Router();

// Invoice CRUD
router.get('/', caInvoiceController.getInvoices);
router.get('/:id', caInvoiceController.getInvoice);
router.post('/', caInvoiceController.createInvoice);

// Invoice dispatch and automation
router.post('/:id/send', caInvoiceController.sendInvoice);
router.post('/:id/announce-call', caInvoiceController.announceCall);
router.post('/:id/followup-call', caInvoiceController.followupCall);

// Dual verification workflow
router.post('/:id/claim-payment', caInvoiceController.claimPayment);
router.post('/:id/verify-payment', caInvoiceController.verifyPayment);
router.post('/:id/reject-claim', caInvoiceController.rejectClaim);

// PDF download
router.get('/:id/pdf', caInvoiceController.downloadInvoicePdf);

export default router;
