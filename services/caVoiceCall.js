import axios from 'axios';
import logger from '../utils/logger.js';

/**
 * AI Voice Call Service for invoice announcements and payment follow-ups
 * Integrates with LiveKit-based voice agent system
 */

const VOICE_API_URL = process.env.VOICE_API_URL || 'http://localhost:8000/api';
const BUSINESS_HOURS_START = 10; // 10 AM
const BUSINESS_HOURS_END = 19;   // 7 PM

/**
 * Trigger invoice announcement voice call
 */
export async function triggerInvoiceAnnouncementCall(client, invoice, firmDetails, options = {}) {
  try {
    logger.info(`Triggering invoice announcement call for ${client.name} - Invoice ${invoice.invoiceNumber}`);

    // Check if within business hours
    if (!isWithinBusinessHours() && !options.override) {
      logger.info(`Outside business hours, scheduling call for next business hour`);
      return {
        success: false,
        scheduled: true,
        scheduledFor: getNextBusinessHour(),
        reason: 'outside_business_hours'
      };
    }

    // Check consent
    if (client.whatsappConsent?.status === 'opted_out') {
      logger.warn(`Client ${client._id} has opted out, skipping call`);
      return {
        success: false,
        error: 'Client opted out'
      };
    }

    const amountFormatted = formatRupeesVoice(invoice.totalPaise);
    const dueDate = invoice.dueAt ? formatDateVoice(new Date(invoice.dueAt)) : 'soon';
    const invoiceMonth = new Date(invoice.issuedAt || invoice.createdAt).toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });

    // Prepare call context
    const callContext = {
      call_purpose: 'invoice_announcement',
      client_name: client.name,
      firm_name: firmDetails.name || 'your CA firm',
      invoice_number: invoice.invoiceNumber,
      amount_text: amountFormatted,
      amount_rupees: (invoice.totalPaise / 100).toFixed(2),
      service_period: invoiceMonth,
      due_date: dueDate,
      channel_sent: 'WhatsApp',
      voice_script: `Namaste ${client.name}, this is an automated announcement from ${firmDetails.name || 'your CA firm'}. We have just sent your invoice of ${amountFormatted} for ${invoiceMonth} to your WhatsApp. Please review the invoice and complete the payment before ${dueDate}. If you need any assistance, feel free to reply to our WhatsApp message. Thank you and have a great day!`
    };

    // Trigger LiveKit voice call
    const response = await axios.post(`${VOICE_API_URL}/launch-call`, {
      phone: client.phone,
      context: callContext,
      metadata: {
        owner: invoice.owner.toString(),
        client_id: client._id.toString(),
        invoice_id: invoice._id.toString(),
        call_type: 'invoice_announcement'
      }
    }, {
      timeout: 10000
    });

    if (response.data.success) {
      logger.info(`Invoice announcement call initiated successfully - CallLog ID: ${response.data.callLogId}`);
      return {
        success: true,
        callLogId: response.data.callLogId,
        roomName: response.data.roomName,
        status: 'calling'
      };
    } else {
      throw new Error(response.data.error || 'Voice call failed');
    }

  } catch (error) {
    logger.error(`Voice call error for invoice ${invoice.invoiceNumber}:`, error.message);
    return {
      success: false,
      error: error.message,
      status: 'failed'
    };
  }
}

/**
 * Trigger payment follow-up voice call
 */
export async function triggerPaymentFollowupCall(client, invoice, followupType = 'due_soon', firmDetails, options = {}) {
  try {
    logger.info(`Triggering payment follow-up call (${followupType}) for ${client.name} - Invoice ${invoice.invoiceNumber}`);

    // Check if within business hours
    if (!isWithinBusinessHours() && !options.override) {
      logger.info(`Outside business hours, scheduling call for next business hour`);
      return {
        success: false,
        scheduled: true,
        scheduledFor: getNextBusinessHour(),
        reason: 'outside_business_hours'
      };
    }

    // Check consent
    if (client.whatsappConsent?.status === 'opted_out') {
      logger.warn(`Client ${client._id} has opted out, skipping call`);
      return {
        success: false,
        error: 'Client opted out'
      };
    }

    const amountFormatted = formatRupeesVoice(invoice.totalPaise);
    const dueDate = invoice.dueAt ? formatDateVoice(new Date(invoice.dueAt)) : 'soon';

    let voiceScript = '';

    switch (followupType) {
      case 'due_soon':
        voiceScript = `Hello ${client.name}, calling from ${firmDetails.name || 'your CA firm'} regarding your invoice number ${invoice.invoiceNumber} of ${amountFormatted} which is due on ${dueDate}. This is a friendly reminder to process the payment. Has the payment been completed, or would you like us to resend the payment details?`;
        break;

      case 'due_today':
        voiceScript = `Hello ${client.name}, calling from ${firmDetails.name || 'your CA firm'}. Your invoice number ${invoice.invoiceNumber} of ${amountFormatted} is due today. We kindly request you to process the payment immediately. Have you already made the payment, or do you need any assistance?`;
        break;

      case 'overdue':
        voiceScript = `Hello ${client.name}, calling from ${firmDetails.name || 'your CA firm'} regarding your pending invoice number ${invoice.invoiceNumber} of ${amountFormatted} which was due on ${dueDate}. The payment is now overdue. Has the payment been processed, or would you like to discuss a payment arrangement?`;
        break;

      default:
        voiceScript = `Hello ${client.name}, calling from ${firmDetails.name || 'your CA firm'} regarding invoice ${invoice.invoiceNumber} of ${amountFormatted}. Has the payment been processed?`;
    }

    // Prepare call context
    const callContext = {
      call_purpose: 'payment_followup',
      followup_type: followupType,
      client_name: client.name,
      firm_name: firmDetails.name || 'your CA firm',
      invoice_number: invoice.invoiceNumber,
      amount_text: amountFormatted,
      amount_rupees: (invoice.totalPaise / 100).toFixed(2),
      due_date: dueDate,
      voice_script: voiceScript,
      expected_intents: ['payment_confirmed', 'payment_pending', 'need_assistance', 'dispute']
    };

    // Trigger LiveKit voice call
    const response = await axios.post(`${VOICE_API_URL}/launch-call`, {
      phone: client.phone,
      context: callContext,
      metadata: {
        owner: invoice.owner.toString(),
        client_id: client._id.toString(),
        invoice_id: invoice._id.toString(),
        call_type: 'payment_followup',
        followup_type: followupType
      }
    }, {
      timeout: 10000
    });

    if (response.data.success) {
      logger.info(`Payment follow-up call initiated successfully - CallLog ID: ${response.data.callLogId}`);
      return {
        success: true,
        callLogId: response.data.callLogId,
        roomName: response.data.roomName,
        status: 'calling'
      };
    } else {
      throw new Error(response.data.error || 'Voice call failed');
    }

  } catch (error) {
    logger.error(`Payment follow-up call error:`, error.message);
    return {
      success: false,
      error: error.message,
      status: 'failed'
    };
  }
}

/**
 * Process AI-detected payment claim from call
 */
export async function processPaymentClaimFromCall(invoice, callLog, analysisResult) {
  try {
    logger.info(`Processing payment claim from call for invoice ${invoice._id}`);

    // Extract payment claim information
    const claim = {
      status: 'ai_verified',
      claimedAt: new Date(),
      claimedVia: 'voice_call',
      callLogId: callLog._id,
      transcriptSnippet: analysisResult.transcriptSnippet || 'Payment confirmed via voice call',
      claimedUtr: analysisResult.utr || null,
      claimedAmount: analysisResult.amount || invoice.totalPaise,
      clientNotes: analysisResult.notes || ''
    };

    return claim;

  } catch (error) {
    logger.error(`Error processing payment claim:`, error);
    throw error;
  }
}

/**
 * Check if current time is within business hours
 */
function isWithinBusinessHours() {
  const now = new Date();
  const hour = now.getHours();
  const day = now.getDay();
  
  // Sunday = 0, Saturday = 6
  if (day === 0) return false; // No calls on Sunday
  
  return hour >= BUSINESS_HOURS_START && hour < BUSINESS_HOURS_END;
}

/**
 * Get next available business hour
 */
function getNextBusinessHour() {
  const now = new Date();
  const next = new Date(now);
  
  // If before business hours today, set to start of business hours
  if (now.getHours() < BUSINESS_HOURS_START) {
    next.setHours(BUSINESS_HOURS_START, 0, 0, 0);
    return next;
  }
  
  // Otherwise, set to start of business hours tomorrow
  next.setDate(next.getDate() + 1);
  next.setHours(BUSINESS_HOURS_START, 0, 0, 0);
  
  // Skip Sunday
  if (next.getDay() === 0) {
    next.setDate(next.getDate() + 1);
  }
  
  return next;
}

/**
 * Format rupees for voice (e.g., "three thousand five hundred rupees")
 */
function formatRupeesVoice(paise) {
  const rupees = Math.floor(paise / 100);
  const paisa = paise % 100;
  
  if (paisa === 0) {
    return `rupees ${rupees}`;
  }
  return `rupees ${rupees} and ${paisa} paise`;
}

/**
 * Format date for voice (e.g., "15th November 2026")
 */
function formatDateVoice(date) {
  const day = date.getDate();
  const month = date.toLocaleDateString('en-IN', { month: 'long' });
  const year = date.getFullYear();
  
  const suffix = day === 1 || day === 21 || day === 31 ? 'st' :
                 day === 2 || day === 22 ? 'nd' :
                 day === 3 || day === 23 ? 'rd' : 'th';
  
  return `${day}${suffix} ${month} ${year}`;
}

export default {
  triggerInvoiceAnnouncementCall,
  triggerPaymentFollowupCall,
  processPaymentClaimFromCall,
  isWithinBusinessHours,
  getNextBusinessHour
};
