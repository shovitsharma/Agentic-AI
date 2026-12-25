import cron from 'node-cron';
import logger from '../utils/logger.js';
import CaClient from '../models/CaClient.js';
import CaInvoice from '../models/CaInvoice.js';
import CaNotification from '../models/CaNotification.js';
import { generateInvoicePdf } from '../services/caInvoicePdf.js';
import { sendInvoiceWhatsApp, sendPaymentReminderWhatsApp } from '../services/caWhatsApp.js';
import { triggerInvoiceAnnouncementCall, triggerPaymentFollowupCall } from '../services/caVoiceCall.js';

/**
 * CA Billing Scheduler
 * Runs daily at 09:00 IST to:
 * 1. Generate recurring invoices based on client billing profiles
 * 2. Process payment follow-up cadence for unpaid invoices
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
 * Main billing scheduler - runs daily at 09:00 IST
 */
function startBillingScheduler() {
  // Schedule: Every day at 09:00 AM IST (00 09 * * *)
  cron.schedule('0 9 * * *', async () => {
    logger.info('🔄 Starting daily billing scheduler run');
    
    try {
      await generateRecurringInvoices();
      await processPaymentFollowups();
      
      logger.info('✅ Daily billing scheduler completed successfully');
    } catch (error) {
      logger.error('❌ Billing scheduler error:', error);
    }
  }, {
    timezone: 'Asia/Kolkata'
  });

  logger.info('📅 Billing scheduler initialized - runs daily at 09:00 IST');
}

/**
 * Generate recurring invoices for clients whose billing day is today
 */
async function generateRecurringInvoices() {
  try {
    const today = new Date();
    const dayOfMonth = today.getDate();
    
    logger.info(`Checking for clients with billing day ${dayOfMonth}`);

    // Find clients with billing day = today and auto-generation enabled
    const clients = await CaClient.find({
      'billingProfile.billingDayOfMonth': dayOfMonth,
      'billingProfile.autoSendWhatsApp': true,
      archived: false
    }).populate('owner');

    logger.info(`Found ${clients.length} clients for invoice generation`);

    for (const client of clients) {
      try {
        // Generate invoice for each configured service
        for (const serviceConfig of client.servicesConfig || []) {
          await generateAndDispatchInvoice(client, serviceConfig);
        }
      } catch (error) {
        logger.error(`Failed to generate invoice for client ${client._id}:`, error);
      }
    }

  } catch (error) {
    logger.error('Error in generateRecurringInvoices:', error);
    throw error;
  }
}

/**
 * Generate and dispatch invoice for a client service
 */
async function generateAndDispatchInvoice(client, serviceConfig) {
  try {
    const now = new Date();
    const financialYear = getCurrentFinancialYear();
    const recurringPeriod = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

    // Check if invoice already exists for this period
    const existingInvoice = await CaInvoice.findOne({
      owner: client.owner,
      client: client._id,
      recurringPeriod: recurringPeriod,
      archived: false
    });

    if (existingInvoice) {
      logger.info(`Invoice already exists for client ${client._id} period ${recurringPeriod}`);
      return;
    }

    // Generate unique invoice number
    const invoiceNumber = await generateInvoiceNumber(client.owner, financialYear);

    // Calculate due date
    const dueDays = client.billingProfile?.dueDays || 7;
    const dueAt = new Date(now);
    dueAt.setDate(dueAt.getDate() + dueDays);

    // Create invoice
    const invoice = new CaInvoice({
      owner: client.owner,
      client: client._id,
      invoiceNumber,
      financialYear,
      items: [{
        description: `${serviceConfig.serviceName} - ${serviceConfig.frequency} service for ${now.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })}`,
        quantity: 1,
        unitPricePaise: serviceConfig.feePaise,
        discountBps: 0,
        taxBps: 1800 // 18% GST
      }],
      recurringPeriod,
      issuedAt: now,
      dueAt,
      bankDetails: client.billingProfile?.bankDetails || FIRM_DETAILS.bankDetails,
      status: 'draft'
    });

    await invoice.save();
    logger.info(`Created invoice ${invoiceNumber} for client ${client.name}`);

    // Generate PDF
    const pdfBuffer = await generateInvoicePdf(invoice, client, FIRM_DETAILS);

    // Send via WhatsApp
    if (client.billingProfile?.autoSendWhatsApp !== false) {
      const whatsappResult = await sendInvoiceWhatsApp(client, invoice, pdfBuffer);
      
      if (whatsappResult.success) {
        invoice.deliveryStatus = 'sent';
        invoice.sentAt = new Date();
        invoice.status = 'sent';
        await invoice.save();

        logger.info(`Invoice ${invoiceNumber} sent via WhatsApp successfully`);

        // Trigger AI announcement call
        if (client.billingProfile?.autoVoiceAnnouncement !== false) {
          setTimeout(async () => {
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
              
              logger.info(`Announcement call completed for invoice ${invoiceNumber}`);
            } else if (callResult.scheduled) {
              invoice.announcementCall = {
                status: 'scheduled',
                nextRetryAt: callResult.scheduledFor,
                attempts: 0
              };
              await invoice.save();
            }
          }, 5 * 60 * 1000); // Wait 5 minutes after WhatsApp
        }

        // Create notification
        await CaNotification.create({
          owner: client.owner,
          type: 'invoice.sent',
          message: `Invoice ${invoiceNumber} sent to ${client.name} for ${formatRupees(invoice.totalPaise)}`,
          link: `/ca/invoices/${invoice._id}`,
          client: client._id,
          invoice: invoice._id,
          priority: 'medium'
        });
      }
    }

  } catch (error) {
    logger.error(`Error generating invoice for client ${client._id}:`, error);
    throw error;
  }
}

/**
 * Process payment follow-up cadence for unpaid/overdue invoices
 */
async function processPaymentFollowups() {
  try {
    const now = new Date();
    logger.info('Processing payment follow-ups');

    // Find invoices that need follow-up
    const invoices = await CaInvoice.find({
      status: { $in: ['sent', 'announced', 'followup_pending'] },
      'paymentClaim.status': { $ne: 'ai_verified' }, // Don't follow up if payment claimed
      $or: [
        { nextFollowupAt: { $lte: now } },
        { nextFollowupAt: null, dueAt: { $lte: new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000) } } // Due in 3 days
      ],
      archived: false
    }).populate('client owner');

    logger.info(`Found ${invoices.length} invoices for follow-up`);

    for (const invoice of invoices) {
      try {
        await processInvoiceFollowup(invoice);
      } catch (error) {
        logger.error(`Failed to process follow-up for invoice ${invoice._id}:`, error);
      }
    }

  } catch (error) {
    logger.error('Error in processPaymentFollowups:', error);
    throw error;
  }
}

/**
 * Process follow-up for a single invoice
 * Follow-up Cadence:
 * - T-3: Friendly reminder via WhatsApp
 * - T-0: Urgent reminder via WhatsApp + AI call
 * - T+3: Escalation via WhatsApp + AI call
 */
async function processInvoiceFollowup(invoice) {
  try {
    const client = invoice.client;
    const now = new Date();
    const dueDate = new Date(invoice.dueAt);
    const daysUntilDue = Math.floor((dueDate - now) / (1000 * 60 * 60 * 24));
    
    let followupType = '';
    let shouldCall = false;

    // Determine follow-up type based on days until due
    if (daysUntilDue >= 2 && daysUntilDue <= 3) {
      followupType = 'due_soon';
      shouldCall = false; // WhatsApp only
    } else if (daysUntilDue >= -1 && daysUntilDue <= 1) {
      followupType = 'due_today';
      shouldCall = true; // WhatsApp + Call
    } else if (daysUntilDue < -1) {
      followupType = 'overdue';
      shouldCall = true; // WhatsApp + Call
    } else {
      // Not yet time for follow-up
      return;
    }

    // Check if already followed up today
    const lastFollowup = invoice.followups?.[invoice.followups.length - 1];
    if (lastFollowup && isSameDay(new Date(lastFollowup.scheduledAt), now)) {
      logger.info(`Already followed up today for invoice ${invoice.invoiceNumber}`);
      return;
    }

    // Check cool-down: max 1 call per 24 hours
    if (shouldCall && invoice.lastFollowupAt) {
      const hoursSinceLastFollowup = (now - new Date(invoice.lastFollowupAt)) / (1000 * 60 * 60);
      if (hoursSinceLastFollowup < 24) {
        logger.info(`Cool-down active for invoice ${invoice.invoiceNumber}, skipping call`);
        shouldCall = false;
      }
    }

    logger.info(`Processing ${followupType} follow-up for invoice ${invoice.invoiceNumber}`);

    // Send WhatsApp reminder
    if (client.billingProfile?.autoPaymentFollowup !== false) {
      const whatsappResult = await sendPaymentReminderWhatsApp(client, invoice, followupType);
      
      if (whatsappResult.success) {
        invoice.followups.push({
          scheduledAt: now,
          completedAt: now,
          status: 'sent',
          channel: 'whatsapp',
          attemptNumber: (invoice.followups?.length || 0) + 1,
          notes: `${followupType} reminder sent`
        });

        logger.info(`WhatsApp reminder sent for invoice ${invoice.invoiceNumber}`);
      }
    }

    // Trigger AI call if required
    if (shouldCall && client.billingProfile?.autoVoiceAnnouncement !== false) {
      const callResult = await triggerPaymentFollowupCall(client, invoice, followupType, FIRM_DETAILS);
      
      if (callResult.success) {
        invoice.followups.push({
          scheduledAt: now,
          completedAt: now,
          status: 'sent',
          channel: 'voice',
          attemptNumber: (invoice.followups?.length || 0) + 1,
          notes: `${followupType} call initiated`
        });

        invoice.lastFollowupAt = now;
        logger.info(`Follow-up call initiated for invoice ${invoice.invoiceNumber}`);
      }
    }

    // Update invoice status and next follow-up time
    invoice.status = 'followup_pending';
    
    // Schedule next follow-up based on type
    if (followupType === 'due_soon') {
      invoice.nextFollowupAt = dueDate; // Follow up on due date
    } else if (followupType === 'due_today') {
      const nextFollowup = new Date(now);
      nextFollowup.setDate(nextFollowup.getDate() + 3); // Follow up 3 days after due
      invoice.nextFollowupAt = nextFollowup;
    } else if (followupType === 'overdue') {
      const nextFollowup = new Date(now);
      nextFollowup.setDate(nextFollowup.getDate() + 7); // Follow up weekly for overdue
      invoice.nextFollowupAt = nextFollowup;
    }

    await invoice.save();

    // Create notification for overdue invoices
    if (followupType === 'overdue') {
      await CaNotification.create({
        owner: invoice.owner,
        type: 'payment.overdue',
        message: `Payment overdue: Invoice ${invoice.invoiceNumber} from ${client.name} - ${formatRupees(invoice.totalPaise)}`,
        link: `/ca/invoices/${invoice._id}`,
        client: client._id,
        invoice: invoice._id,
        priority: 'high'
      });
    }

  } catch (error) {
    logger.error(`Error processing follow-up for invoice ${invoice._id}:`, error);
    throw error;
  }
}

/**
 * Helper functions
 */

function getCurrentFinancialYear() {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth(); // 0-indexed
  
  // Indian FY: April 1 to March 31
  if (month >= 3) { // April onwards
    return `${year}-${String(year + 1).slice(2)}`;
  } else {
    return `${year - 1}-${String(year).slice(2)}`;
  }
}

async function generateInvoiceNumber(owner, financialYear) {
  const prefix = `INV/${financialYear}/`;
  
  // Find the latest invoice for this owner and FY
  const latestInvoice = await CaInvoice.findOne({
    owner,
    financialYear,
    invoiceNumber: { $regex: `^${prefix}` }
  }).sort({ createdAt: -1 });

  let sequence = 1;
  if (latestInvoice) {
    const match = latestInvoice.invoiceNumber.match(/\/(\d+)$/);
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

function isSameDay(date1, date2) {
  return date1.getFullYear() === date2.getFullYear() &&
         date1.getMonth() === date2.getMonth() &&
         date1.getDate() === date2.getDate();
}

// Start the scheduler
startBillingScheduler();

export default {
  startBillingScheduler,
  generateRecurringInvoices,
  processPaymentFollowups
};
