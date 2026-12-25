import logger from '../utils/logger.js';
import CaInvoice from '../models/CaInvoice.js';
import CaClient from '../models/CaClient.js';
import CaReceipt from '../models/CaReceipt.js';
import CaNotification from '../models/CaNotification.js';
import { generateInvoicePdf, generateReceiptPdf } from './caInvoicePdf.js';
import { sendInvoiceWhatsApp, sendPaymentConfirmationWhatsApp } from './caWhatsApp.js';
import { triggerInvoiceAnnouncementCall, processPaymentClaimFromCall } from './caVoiceCall.js';

/**
 * CA Invoice Automation Service
 * Orchestrates Layer 1 (Generation -> WhatsApp -> Voice) and Layer 2 (Payment Claim -> CA Verification)
 */

const FIRM_DETAILS = {
  name: process.env.FIRM_NAME || 'Professional Chartered Accountants',
  address: process.env.FIRM_ADDRESS || '',
  gstin: process.env.FIRM_GSTIN || '',
  pan: process.env.FIRM_PAN || '',
  phone: process.env.FIRM_PHONE || '',
  email: process.env.FIRM_EMAIL || '',
  bankDetails: {
    accountName: process.env.BANK_ACCOUNT_NAME || '',
    accountNumber: process.env.BANK_ACCOUNT_NUMBER || '',
    ifsc: process.env.BANK_IFSC || '',
    bankName: process.env.BANK_NAME || '',
    upiId: process.env.FIRM_UPI_ID || ''
  }
};

/**
 * Layer 1: Complete invoice dispatch flow (PDF -> WhatsApp -> Voice Announcement)
 */
export async function dispatchInvoiceComplete(invoiceId) {
  try {
    const invoice = await CaInvoice.findById(invoiceId).populate('client owner');
    if (!invoice) {
      throw new Error('Invoice not found');
    }

    const client = invoice.client;
    logger.info(`Starting complete dispatch for invoice ${invoice.invoiceNumber}`);

    // Step 1: Generate PDF
    const pdfBuffer = await generateInvoicePdf(invoice, client, FIRM_DETAILS);
    logger.info(`PDF generated for invoice ${invoice.invoiceNumber}`);

    // Step 2: Send via WhatsApp
    const whatsappResult = await sendInvoiceWhatsApp(client, invoice, pdfBuffer);
    
    if (!whatsappResult.success) {
      logger.error(`WhatsApp send failed for invoice ${invoice.invoiceNumber}:`, whatsappResult.error);
      
      invoice.deliveryStatus = 'failed';
      await invoice.save();
      
      return {
        success: false,
        stage: 'whatsapp',
        error: whatsappResult.error,
        invoice
      };
    }

    // Update invoice status
    invoice.deliveryStatus = 'sent';
    invoice.sentAt = new Date();
    invoice.status = 'sent';
    await invoice.save();

    logger.info(`Invoice ${invoice.invoiceNumber} sent via WhatsApp successfully`);

    // Step 3: Trigger AI announcement call (5 minutes after WhatsApp)
    setTimeout(async () => {
      try {
        const callResult = await triggerInvoiceAnnouncementCall(client, invoice, FIRM_DETAILS);
        
        if (callResult.success) {
          invoice.announcementCall = {
            status: 'completed',
            callLogId: callResult.callLogId,
            calledAt: new Date(),
            attempts: 1
          };
          invoice.status = 'announced';
          await invoice.save();
          
          logger.info(`Announcement call completed for invoice ${invoice.invoiceNumber}`);

          // Create notification
          await CaNotification.create({
            owner: invoice.owner,
            type: 'invoice.announced',
            message: `Invoice ${invoice.invoiceNumber} announced via voice call to ${client.name}`,
            link: `/ca/invoices/${invoice._id}`,
            client: client._id,
            invoice: invoice._id,
            priority: 'low'
          });
        } else if (callResult.scheduled) {
          invoice.announcementCall = {
            status: 'scheduled',
            nextRetryAt: callResult.scheduledFor,
            attempts: 0
          };
          await invoice.save();
          logger.info(`Announcement call scheduled for ${callResult.scheduledFor}`);
        } else {
          logger.error(`Announcement call failed:`, callResult.error);
        }
      } catch (error) {
        logger.error(`Error in announcement call:`, error);
      }
    }, 5 * 60 * 1000); // 5 minutes

    // Create notification
    await CaNotification.create({
      owner: invoice.owner,
      type: 'invoice.sent',
      message: `Invoice ${invoice.invoiceNumber} sent to ${client.name} - ${formatRupees(invoice.totalPaise)}`,
      link: `/ca/invoices/${invoice._id}`,
      client: client._id,
      invoice: invoice._id,
      priority: 'medium'
    });

    return {
      success: true,
      stage: 'completed',
      invoice,
      whatsappMessageId: whatsappResult.messageId
    };

  } catch (error) {
    logger.error(`Error in dispatchInvoiceComplete:`, error);
    throw error;
  }
}

/**
 * Trigger manual announcement call for invoice
 */
export async function triggerManualAnnouncementCall(invoiceId) {
  try {
    const invoice = await CaInvoice.findById(invoiceId).populate('client owner');
    if (!invoice) {
      throw new Error('Invoice not found');
    }

    const client = invoice.client;
    const callResult = await triggerInvoiceAnnouncementCall(client, invoice, FIRM_DETAILS, { override: true });
    
    if (callResult.success) {
      invoice.announcementCall = invoice.announcementCall || {};
      invoice.announcementCall.status = 'calling';
      invoice.announcementCall.callLogId = callResult.callLogId;
      invoice.announcementCall.attempts = (invoice.announcementCall.attempts || 0) + 1;
      await invoice.save();
      
      logger.info(`Manual announcement call triggered for invoice ${invoice.invoiceNumber}`);
      
      return {
        success: true,
        callLogId: callResult.callLogId,
        invoice
      };
    }

    return callResult;

  } catch (error) {
    logger.error(`Error triggering manual announcement call:`, error);
    throw error;
  }
}

/**
 * Layer 2: Record AI-verified payment claim
 */
export async function recordPaymentClaim(invoiceId, claimData) {
  try {
    const invoice = await CaInvoice.findById(invoiceId).populate('client owner');
    if (!invoice) {
      throw new Error('Invoice not found');
    }

    logger.info(`Recording payment claim for invoice ${invoice.invoiceNumber}`);

    // Update payment claim
    invoice.paymentClaim = {
      status: 'ai_verified',
      claimedAt: new Date(),
      claimedVia: claimData.claimedVia || 'voice_call',
      callLogId: claimData.callLogId,
      transcriptSnippet: claimData.transcriptSnippet || '',
      claimedUtr: claimData.utr || null,
      claimedAmount: claimData.amount || invoice.totalPaise,
      clientNotes: claimData.notes || ''
    };

    invoice.status = 'ai_verified';
    await invoice.save();

    logger.info(`Payment claim recorded for invoice ${invoice.invoiceNumber} - Status: AI_VERIFIED`);

    // Cancel any pending follow-ups
    invoice.nextFollowupAt = null;
    await invoice.save();

    // Create high-priority notification for CA
    await CaNotification.create({
      owner: invoice.owner,
      type: 'payment.claimed',
      message: `🔔 Payment claimed by ${invoice.client.name} for invoice ${invoice.invoiceNumber} - ${formatRupees(invoice.totalPaise)}. Verification required.`,
      link: `/ca/invoices/${invoice._id}`,
      client: invoice.client._id,
      invoice: invoice._id,
      priority: 'urgent',
      metadata: {
        claimedVia: claimData.claimedVia,
        claimedUtr: claimData.utr
      }
    });

    return {
      success: true,
      invoice,
      claim: invoice.paymentClaim
    };

  } catch (error) {
    logger.error(`Error recording payment claim:`, error);
    throw error;
  }
}

/**
 * Layer 2: CA verifies payment and issues receipt
 */
export async function verifyPaymentAndIssueReceipt(invoiceId, verificationData, userId) {
  try {
    const invoice = await CaInvoice.findById(invoiceId).populate('client owner');
    if (!invoice) {
      throw new Error('Invoice not found');
    }

    if (invoice.paymentClaim?.status !== 'ai_verified') {
      throw new Error('Invoice does not have an AI-verified payment claim');
    }

    logger.info(`CA verifying payment for invoice ${invoice.invoiceNumber}`);

    // Update payment claim with CA verification
    invoice.paymentClaim.status = 'ca_verified';
    invoice.paymentClaim.verifiedAt = new Date();
    invoice.paymentClaim.verifiedBy = userId;
    invoice.paymentClaim.actualAmountReceived = verificationData.actualAmount || invoice.totalPaise;
    invoice.paymentClaim.bankAccount = verificationData.bankAccount || '';
    invoice.paymentClaim.actualTransactionRef = verificationData.transactionRef || invoice.paymentClaim.claimedUtr || '';
    invoice.paymentClaim.actualSettlementDate = verificationData.settlementDate || new Date();
    invoice.paymentClaim.verificationNotes = verificationData.notes || '';

    invoice.paidPaise = verificationData.actualAmount || invoice.totalPaise;
    invoice.paidAt = verificationData.settlementDate || new Date();
    invoice.status = 'paid';
    await invoice.save();

    logger.info(`Payment verified for invoice ${invoice.invoiceNumber} - Status: PAID`);

    // Generate receipt
    const receiptNumber = await generateReceiptNumber(invoice.owner);
    
    const receipt = new CaReceipt({
      owner: invoice.owner,
      receiptNumber,
      invoice: invoice._id,
      client: invoice.client._id,
      amountPaise: verificationData.actualAmount || invoice.totalPaise,
      paymentMode: verificationData.paymentMode || 'upi',
      transactionRef: verificationData.transactionRef || invoice.paymentClaim.claimedUtr || '',
      bankAccount: verificationData.bankAccount || '',
      paidAt: verificationData.settlementDate || new Date(),
      status: 'paid',
      notes: verificationData.notes || '',
      issuedBy: userId
    });

    await receipt.save();
    logger.info(`Receipt ${receiptNumber} issued for invoice ${invoice.invoiceNumber}`);

    // Send payment confirmation via WhatsApp
    try {
      await sendPaymentConfirmationWhatsApp(invoice.client, invoice, receipt);
    } catch (error) {
      logger.error(`Failed to send payment confirmation WhatsApp:`, error);
    }

    // Create notification
    await CaNotification.create({
      owner: invoice.owner,
      type: 'payment.verified',
      message: `✅ Payment verified and receipt ${receiptNumber} issued for ${invoice.client.name} - Invoice ${invoice.invoiceNumber}`,
      link: `/ca/invoices/${invoice._id}`,
      client: invoice.client._id,
      invoice: invoice._id,
      priority: 'low',
      metadata: {
        receiptNumber: receiptNumber
      }
    });

    return {
      success: true,
      invoice,
      receipt
    };

  } catch (error) {
    logger.error(`Error in verifyPaymentAndIssueReceipt:`, error);
    throw error;
  }
}

/**
 * Layer 2: CA rejects payment claim
 */
export async function rejectPaymentClaim(invoiceId, rejectionData, userId) {
  try {
    const invoice = await CaInvoice.findById(invoiceId).populate('client owner');
    if (!invoice) {
      throw new Error('Invoice not found');
    }

    if (invoice.paymentClaim?.status !== 'ai_verified') {
      throw new Error('Invoice does not have an AI-verified payment claim to reject');
    }

    logger.info(`CA rejecting payment claim for invoice ${invoice.invoiceNumber}`);

    // Update payment claim with rejection
    invoice.paymentClaim.status = 'rejected';
    invoice.paymentClaim.rejectedAt = new Date();
    invoice.paymentClaim.rejectedBy = userId;
    invoice.paymentClaim.rejectionReason = rejectionData.reason || '';

    // Revert invoice status to follow-up pending
    invoice.status = 'followup_pending';
    
    // Schedule next follow-up
    const nextFollowup = new Date();
    nextFollowup.setDate(nextFollowup.getDate() + 2); // Follow up in 2 days
    invoice.nextFollowupAt = nextFollowup;

    await invoice.save();

    logger.info(`Payment claim rejected for invoice ${invoice.invoiceNumber}, reverted to FOLLOWUP_PENDING`);

    // Create notification
    await CaNotification.create({
      owner: invoice.owner,
      type: 'payment.verified',
      message: `Payment claim rejected for invoice ${invoice.invoiceNumber} from ${invoice.client.name}. Reason: ${rejectionData.reason}`,
      link: `/ca/invoices/${invoice._id}`,
      client: invoice.client._id,
      invoice: invoice._id,
      priority: 'medium',
      metadata: {
        rejectionReason: rejectionData.reason
      }
    });

    return {
      success: true,
      invoice
    };

  } catch (error) {
    logger.error(`Error in rejectPaymentClaim:`, error);
    throw error;
  }
}

/**
 * Helper functions
 */

async function generateReceiptNumber(owner) {
  const year = new Date().getFullYear();
  const prefix = `RCT/${year}/`;
  
  const latestReceipt = await CaReceipt.findOne({
    owner,
    receiptNumber: { $regex: `^${prefix}` }
  }).sort({ createdAt: -1 });

  let sequence = 1;
  if (latestReceipt) {
    const match = latestReceipt.receiptNumber.match(/\/(\d+)$/);
    if (match) {
      sequence = parseInt(match[1]) + 1;
    }
  }

  return `${prefix}${String(sequence).padStart(4, '0')}`;
}

function formatRupees(paise) {
  const rupees = (paise / 100).toFixed(2);
  return `₹${parseFloat(rupees).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export default {
  dispatchInvoiceComplete,
  triggerManualAnnouncementCall,
  recordPaymentClaim,
  verifyPaymentAndIssueReceipt,
  rejectPaymentClaim
};
