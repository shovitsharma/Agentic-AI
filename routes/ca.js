import express from 'express';
import multer from 'multer';
import verifyJWT from '../middleware/verifyJWT.js';
import caWorkspace, { requireCaAdmin, requireCaManager, requireCaPermission } from '../middleware/caWorkspace.js';
import ErrorWrapper from '../errors/ErrorWrapper.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import { MAX_CA_DOC_BYTES } from '../services/caStorage.js';
import { createTask, deleteTask, listTasks, updateTask } from '../controllers/caTaskController.js';
import { getOverview } from '../controllers/caOverviewController.js';
import { listClientActivity } from '../controllers/caClientActivityController.js';
import { archiveWorkflow, createWorkflow, listWorkflowRuns, listWorkflows, retryWorkflowRun, runWorkflow, updateWorkflow } from '../controllers/caWorkflowController.js';
import { createComplianceRule, deactivateComplianceRule, listComplianceRules, seedComplianceRules, updateComplianceRule } from '../controllers/caComplianceController.js';
import { generateClientDeadlines, listClientDeadlines, listDeadlines, updateDeadline } from '../controllers/caDeadlineController.js';
import { getNotificationPreferences, listNotifications, markNotificationsRead, updateNotificationPreferences } from '../controllers/caNotificationController.js';
import { createInvoice, downloadInvoicePdf, getInvoice, listInvoices, markInvoicePaid, markInvoiceSent, sendInvoice, updateInvoice } from '../controllers/caInvoiceController.js';
import { createRecurringInvoice, listRecurringInvoices, updateRecurringInvoice } from '../controllers/caRecurringInvoiceController.js';
import { createInvoicePayment, listInvoicePayments } from '../controllers/caInvoicePaymentController.js';
import { caCollectionReport, downloadCaReceipt, listCaReceipts } from '../controllers/caReceiptController.js';
import { getCaReports } from '../controllers/caReportsController.js';
import { getPushConfig, subscribePush, unsubscribePush } from '../controllers/caPushController.js';
import { createBranch, listBranches, updateBranch } from '../controllers/caBranchController.js';
import { createApiKey, createWebhookEndpoint, deleteWebhookEndpoint, listApiKeys, listWebhookDeliveries, listWebhookEndpoints, revokeApiKey } from '../controllers/caIntegrationController.js';
import { downloadWorkspaceClientExport, listPrivacyRequests, reviewPrivacyRequest } from '../controllers/caPrivacyController.js';
import { createCustomRole, deactivateCustomRole, listCustomRoles, updateCustomRole } from '../controllers/caRoleController.js';
import { archiveProposalTemplate, createProposal, createProposalTemplate, downloadProposalPdf, getProposal, listProposals, listProposalTemplates, sendProposal, updateProposal, updateProposalTemplate } from '../controllers/caProposalController.js';
import { convertLead, createLead, deleteLead, getLead, leadMetrics, listLeads, updateLead } from '../controllers/caLeadController.js';
import { activateOperation, createOperation, getOperation, getOperationHistory, listOperations, pauseOperation, planOperation, previewOperation, resumeOperation, stopExecution, stopOperation, updateOperation } from '../controllers/caOperationController.js';
import { getOperationChatSession, postOperationChatMessage, clearOperationChatSession, listOperationChatSessions, getOperationChatSessionById, deleteOperationChatSession } from '../controllers/caOperationChatController.js';
import {
  addChecklistItem,
  addClientDoc,
  cancelCall,
  createClient,
  createEngagement,
  createTeamMember,
  deleteClient,
  deleteEngagement,
  deleteTeamMember,
  getClient,
  getClientDocDownload,
  getMeta,
  getSettings,
  listAudit,
  listClients,
  listTeam,
  moveStage,
  removeChecklistItem,
  removeClientDoc,
  restoreClient,
  triggerCall,
  updateChecklistItem,
  updateClient,
  updateClientDoc,
  updateEngagement,
  updateSettings,
  updateSpec,
  updateTeamMember,
  uploadClientDoc,
} from '../controllers/caController.js';

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_CA_DOC_BYTES, files: 1 } });
const uploadDocument = (req, res, next) => {
  upload.single('file')(req, res, (error) => {
    if (!error) return next();
    const tooLarge = error.code === 'LIMIT_FILE_SIZE';
    return next(new ErrorHandler(tooLarge ? 413 : 400, tooLarge ? 'Files must be 15 MB or smaller.' : 'Upload a single document file.'));
  });
};

const router = express.Router();
router.use(verifyJWT, caWorkspace);

router.get('/meta', ErrorWrapper(getMeta));
router.get('/overview', ErrorWrapper(getOverview));
router.get('/branches', ErrorWrapper(listBranches));
router.post('/branches', requireCaAdmin, ErrorWrapper(createBranch));
router.patch('/branches/:id', requireCaAdmin, ErrorWrapper(updateBranch));
router.get('/roles', requireCaAdmin, ErrorWrapper(listCustomRoles));
router.post('/roles', requireCaAdmin, ErrorWrapper(createCustomRole));
router.patch('/roles/:id', requireCaAdmin, ErrorWrapper(updateCustomRole));
router.delete('/roles/:id', requireCaAdmin, ErrorWrapper(deactivateCustomRole));
router.get('/integrations/api-keys', requireCaAdmin, ErrorWrapper(listApiKeys));
router.post('/integrations/api-keys', requireCaAdmin, ErrorWrapper(createApiKey));
router.delete('/integrations/api-keys/:id', requireCaAdmin, ErrorWrapper(revokeApiKey));
router.get('/integrations/webhooks', requireCaAdmin, ErrorWrapper(listWebhookEndpoints));
router.post('/integrations/webhooks', requireCaAdmin, ErrorWrapper(createWebhookEndpoint));
router.delete('/integrations/webhooks/:id', requireCaAdmin, ErrorWrapper(deleteWebhookEndpoint));
router.get('/integrations/webhook-deliveries', requireCaAdmin, ErrorWrapper(listWebhookDeliveries));
router.get('/privacy/requests', requireCaAdmin, ErrorWrapper(listPrivacyRequests));
router.patch('/privacy/requests/:id', requireCaAdmin, ErrorWrapper(reviewPrivacyRequest));
router.get('/privacy/clients/:clientId/export', requireCaAdmin, ErrorWrapper(downloadWorkspaceClientExport));

router.get('/settings', ErrorWrapper(getSettings));
router.patch('/settings', requireCaAdmin, ErrorWrapper(updateSettings));

router.get('/leads', ErrorWrapper(listLeads));
router.get('/leads/metrics', ErrorWrapper(leadMetrics));
router.post('/leads', ErrorWrapper(createLead));
router.get('/leads/:id', ErrorWrapper(getLead));
router.patch('/leads/:id', ErrorWrapper(updateLead));
router.post('/leads/:id/convert', ErrorWrapper(convertLead));
router.delete('/leads/:id', requireCaManager, ErrorWrapper(deleteLead));

router.get('/team', ErrorWrapper(listTeam));
router.post('/team', requireCaAdmin, ErrorWrapper(createTeamMember));
router.patch('/team/:id', requireCaAdmin, ErrorWrapper(updateTeamMember));
router.delete('/team/:id', requireCaAdmin, ErrorWrapper(deleteTeamMember));

router.get('/clients', ErrorWrapper(listClients));
router.post('/clients', ErrorWrapper(createClient));
router.get('/clients/:id', ErrorWrapper(getClient));
router.get('/clients/:id/activity', ErrorWrapper(listClientActivity));
router.patch('/clients/:id', ErrorWrapper(updateClient));
router.delete('/clients/:id', requireCaManager, ErrorWrapper(deleteClient));
router.post('/clients/:id/restore', requireCaAdmin, ErrorWrapper(restoreClient));
router.patch('/clients/:id/stage', ErrorWrapper(moveStage));
router.put('/clients/:id/spec', ErrorWrapper(updateSpec));

router.post('/clients/:id/engagements', ErrorWrapper(createEngagement));
router.patch('/clients/:id/engagements/:engagementId', ErrorWrapper(updateEngagement));
router.delete('/clients/:id/engagements/:engagementId', ErrorWrapper(deleteEngagement));

router.post('/clients/:id/engagements/:engagementId/checklist', ErrorWrapper(addChecklistItem));
router.patch('/clients/:id/engagements/:engagementId/checklist/:docType', ErrorWrapper(updateChecklistItem));
router.delete('/clients/:id/engagements/:engagementId/checklist/:docType', ErrorWrapper(removeChecklistItem));

router.get('/deadlines', ErrorWrapper(listDeadlines));
router.get('/clients/:id/deadlines', ErrorWrapper(listClientDeadlines));
router.post('/clients/:id/deadlines', ErrorWrapper(generateClientDeadlines));
router.patch('/deadlines/:id', ErrorWrapper(updateDeadline));

router.post('/clients/:id/call', ErrorWrapper(triggerCall));
router.delete('/clients/:id/call', ErrorWrapper(cancelCall));

router.get('/audit', requireCaAdmin, ErrorWrapper(listAudit));

router.get('/workflows', requireCaAdmin, ErrorWrapper(listWorkflows));
router.post('/workflows', requireCaAdmin, ErrorWrapper(createWorkflow));
router.patch('/workflows/:id', requireCaAdmin, ErrorWrapper(updateWorkflow));
router.delete('/workflows/:id', requireCaAdmin, ErrorWrapper(archiveWorkflow));
router.post('/workflows/:id/run', requireCaAdmin, ErrorWrapper(runWorkflow));
router.get('/workflows/:id/runs', requireCaAdmin, ErrorWrapper(listWorkflowRuns));
router.post('/workflows/:id/runs/:runId/retry', requireCaAdmin, ErrorWrapper(retryWorkflowRun));

router.get('/operations/chat/session', requireCaManager, ErrorWrapper(getOperationChatSession));
router.post('/operations/chat', requireCaManager, ErrorWrapper(postOperationChatMessage));
router.post('/operations/chat/clear', requireCaManager, ErrorWrapper(clearOperationChatSession));
router.get('/operations/chat/sessions', requireCaManager, ErrorWrapper(listOperationChatSessions));
router.get('/operations/chat/sessions/:id', requireCaManager, ErrorWrapper(getOperationChatSessionById));
router.delete('/operations/chat/sessions/:id', requireCaManager, ErrorWrapper(deleteOperationChatSession));

router.get('/operations', requireCaManager, ErrorWrapper(listOperations));
router.post('/operations', requireCaManager, ErrorWrapper(createOperation));
router.post('/operations/plan', requireCaManager, ErrorWrapper(planOperation));
router.post('/operations/preview', requireCaManager, ErrorWrapper(previewOperation));
router.get('/operations/:id', requireCaManager, ErrorWrapper(getOperation));
router.patch('/operations/:id', requireCaManager, ErrorWrapper(updateOperation));
router.post('/operations/:id/activate', requireCaManager, ErrorWrapper(activateOperation));
router.post('/operations/:id/pause', requireCaManager, ErrorWrapper(pauseOperation));
router.post('/operations/:id/resume', requireCaManager, ErrorWrapper(resumeOperation));
router.post('/operations/:id/stop', requireCaManager, ErrorWrapper(stopOperation));
router.post('/operations/:id/executions/:executionId/stop', requireCaManager, ErrorWrapper(stopExecution));
router.get('/operations/:id/history', requireCaManager, ErrorWrapper(getOperationHistory));

router.get('/compliance/rules', ErrorWrapper(listComplianceRules));
router.post('/compliance/rules', requireCaAdmin, ErrorWrapper(createComplianceRule));
router.post('/compliance/rules/seed', requireCaAdmin, ErrorWrapper(seedComplianceRules));
router.patch('/compliance/rules/:id', requireCaAdmin, ErrorWrapper(updateComplianceRule));
router.delete('/compliance/rules/:id', requireCaAdmin, ErrorWrapper(deactivateComplianceRule));

router.get('/notifications', ErrorWrapper(listNotifications));
router.post('/notifications/read', ErrorWrapper(markNotificationsRead));
router.get('/notifications/preferences', ErrorWrapper(getNotificationPreferences));
router.patch('/notifications/preferences', ErrorWrapper(updateNotificationPreferences));
router.get('/notifications/push', ErrorWrapper(getPushConfig));
router.post('/notifications/push', ErrorWrapper(subscribePush));
router.delete('/notifications/push', ErrorWrapper(unsubscribePush));

router.get('/reports/collections', requireCaPermission('reports.read'), ErrorWrapper(caCollectionReport));
router.get('/reports', requireCaPermission('reports.read'), ErrorWrapper(getCaReports));
router.get('/receipts', requireCaManager, ErrorWrapper(listCaReceipts));
router.get('/receipts/:id/pdf', requireCaManager, ErrorWrapper(downloadCaReceipt));

router.get('/invoices', requireCaManager, ErrorWrapper(listInvoices));
router.post('/invoices', requireCaManager, ErrorWrapper(createInvoice));
router.get('/invoices/recurring', requireCaManager, ErrorWrapper(listRecurringInvoices));
router.post('/invoices/recurring', requireCaManager, ErrorWrapper(createRecurringInvoice));
router.patch('/invoices/recurring/:id', requireCaManager, ErrorWrapper(updateRecurringInvoice));
router.get('/invoices/:id/payments', requireCaManager, ErrorWrapper(listInvoicePayments));
router.post('/invoices/:id/payments', requireCaManager, ErrorWrapper(createInvoicePayment));
router.get('/invoices/:id', requireCaManager, ErrorWrapper(getInvoice));
router.patch('/invoices/:id', requireCaManager, ErrorWrapper(updateInvoice));
router.get('/invoices/:id/pdf', requireCaManager, ErrorWrapper(downloadInvoicePdf));
router.post('/invoices/:id/send', requireCaManager, ErrorWrapper(sendInvoice));
router.post('/invoices/:id/mark-sent', requireCaManager, ErrorWrapper(markInvoiceSent));
router.post('/invoices/:id/mark-paid', requireCaManager, ErrorWrapper(markInvoicePaid));

router.get('/proposals/templates', requireCaManager, ErrorWrapper(listProposalTemplates));
router.post('/proposals/templates', requireCaManager, ErrorWrapper(createProposalTemplate));
router.patch('/proposals/templates/:id', requireCaManager, ErrorWrapper(updateProposalTemplate));
router.delete('/proposals/templates/:id', requireCaManager, ErrorWrapper(archiveProposalTemplate));
router.get('/proposals', requireCaManager, ErrorWrapper(listProposals));
router.post('/proposals', requireCaManager, ErrorWrapper(createProposal));
router.get('/proposals/:id', requireCaManager, ErrorWrapper(getProposal));
router.patch('/proposals/:id', requireCaManager, ErrorWrapper(updateProposal));
router.get('/proposals/:id/pdf', requireCaManager, ErrorWrapper(downloadProposalPdf));
router.post('/proposals/:id/send', requireCaManager, ErrorWrapper(sendProposal));

router.get('/tasks', ErrorWrapper(listTasks));
router.post('/tasks', ErrorWrapper(createTask));
router.patch('/tasks/:taskId', ErrorWrapper(updateTask));
router.delete('/tasks/:taskId', ErrorWrapper(deleteTask));

router.post('/clients/:id/docs', ErrorWrapper(addClientDoc));
router.post('/clients/:id/docs/upload', uploadDocument, ErrorWrapper(uploadClientDoc));
router.get('/clients/:id/docs/:docId/download', ErrorWrapper(getClientDocDownload));
router.patch('/clients/:id/docs/:docId', ErrorWrapper(updateClientDoc));
router.delete('/clients/:id/docs/:docId', ErrorWrapper(removeClientDoc));

export default router;
