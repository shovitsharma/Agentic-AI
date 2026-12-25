// Load .env before any other module reads process.env.
import 'dotenv/config';
import { dnsReadyPromise } from './config/dnsResolver.js';
import express from 'express';
import mongoose from 'mongoose';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import os from 'os';
import cluster from 'cluster';
import { cpus } from 'os';
import http from 'http';
import { initializeWebSocketServer } from './config/websocket.js';
import authRoutes from './routes/auth.js';
import configurationBlueprintRoutes from './routes/configurationBlueprint.js';
import assistantRoutes from './routes/assistant.js';
import knowledgeBaseRoutes from './routes/knowledgeBase.js';
import { ErrorHandler } from './errors/ErrorHandler.js';
import bodyParser from 'body-parser';
import helmet from 'helmet';
import flowRoutes from './routes/flowRoutes.js';
import vectorStoreRoutes from './routes/vectorStore.js';
import telephonyRoutes from './routes/telephony.js';
import passport from 'passport';
import './config/passport.js';
import googleAuthRoutes from './routes/googleAuth.js';
import providerConfigRoutes from "./routes/providerConfigRoutes.js";
import batchCallRoutes from './routes/batchCallRoutes.js';
import callLogsRoute from './routes/callLogs.js';
import recordingRoutes from './routes/recording.js';
import startCallbackScheduler from './schedulers/callbackScheduler.js';
import startRetryScheduler from './schedulers/retryScheduler.js';
import startRecurringScheduler from './schedulers/recurringScheduler.js';
import startStaleBatchSweeper from './schedulers/staleBatchSweeper.js';
import startFbLeadScheduler from './schedulers/fbLeadScheduler.js';
import { startCaReminderScheduler } from './services/caReminders.js';
import { startCaWorkflowScheduler } from './services/caWorkflowEngine.js';
import { startCaOperationScheduler } from './services/caOperationEngine.js';
import { startCaInboundMediaSweeper } from './services/caWhatsApp.js';
import startAppointmentReminders from './schedulers/appointmentReminders.js';
import startConfirmationCalls from './schedulers/confirmationCalls.js';
import contactRoutes from "./routes/contactUs.js"
import passwordRoutes from "./routes/password.js"
import vectorStoreProviderRoutes from "./routes/vectorStoreProvider.js"
import sipTrunkRoutes from './routes/sipTrunk.js';
import campaignRoutes from './routes/campaignRoutes.js';
import problemRoutes from './routes/problemRoutes.js';
import inboundConfigurationRoutes from './routes/inboundConfiguration.js';
import redashRoutes from './routes/redashRoutes.js';
import internalRoutes from './routes/internal.js';
import voiceCloneRoutes from './routes/voiceClone.js';
import trainRoutes from './routes/train.js';
import dncRoutes from './routes/dnc.js';
import holidayRoutes from './routes/holidays.js';
import credentialRoutes from './routes/credentialRoutes.js';
import consentRoutes from './routes/consentRoutes.js';
import metaWhatsAppRoutes from './routes/metaWhatsApp.js';
import whatsappRoutes from './routes/whatsapp.js';
import whatsappWebhookRoutes from './routes/whatsappWebhook.js';
import whatsappFlowPublicRoutes from './routes/whatsappFlowPublic.js';
import facebookLeadRoutes from './routes/facebookLead.js';
import billingRoutes from './routes/billing.js';
import audioAssetRoutes from './routes/audioAssets.js';
import appointmentRoutes from './routes/appointments.js';
import caRoutes from './routes/ca.js';
import caPublicApiRoutes from './routes/caPublicApi.js';
import caProposalResponseRoutes from './routes/caProposalResponse.js';
import caPaymentWebhookRoutes from './routes/caPaymentWebhook.js';
import caPortalAuthRoutes from './routes/caPortalAuth.js';
import caEnquiryRoutes from './routes/caEnquiry.js';
import masterDataRoutes from './routes/masterData.js';
import { reconcileUsage, watchBatchWallets } from './controllers/billingController.js';
import { assertEnv, isOriginAllowed, legacyRoutesEnabled } from './config/env.js';
import { requestContext } from './middleware/observability.js';
import { legacyRouteDisabled } from './middleware/legacyRoutes.js';
import { captureError, logger } from './utils/logger.js';
import { jobCounters } from './utils/metrics.js';
import { isRedisAvailable } from './config/redis.js';
import { isStorageConfigured } from './services/caStorage.js';
import { caReminderQueue } from './config/queue.js';


dotenv.config();

assertEnv();

const legacyEnabled = legacyRoutesEnabled();

process.on('unhandledRejection', (reason) => {
    captureError(reason instanceof Error ? reason : new Error(String(reason)), { scope: 'unhandledRejection' });
});

process.on('uncaughtException', (error) => {
    captureError(error, { scope: 'uncaughtException' });
    process.exit(1);
});

const paymentConfig = ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET'];
const missingPaymentConfig = paymentConfig.filter((key) => !String(process.env[key] || '').trim());
if (missingPaymentConfig.length > 0) {
    console.warn(`[Billing] Razorpay payments disabled; missing ${missingPaymentConfig.join(', ')}. See .env.example.`);
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const uploadsDir = path.join(__dirname, 'uploads');

if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
}

const numCPUs = 1;

if (cluster.isPrimary) {    console.log(`Primary ${process.pid} is running`);

    for (let i = 0; i < numCPUs; i++) {
        cluster.fork();
    }

    cluster.on('exit', (worker, code, signal) => {
        console.log(`Worker ${worker.process.pid} died`);
        cluster.fork();
    });
} else {
    const app = express();
    const server = http.createServer(app);
    const PORT = process.env.PORT || 5000;

    // Required behind ngrok / GCP load balancers: without this, proxied
    // requests (X-Forwarded-For) crash express-rate-limit instead of
    // rate-limiting — including Meta webhook deliveries.
    app.set('trust proxy', 1);

    app.use(cors({
        origin: (origin, callback) => callback(null, isOriginAllowed(origin)),
        credentials: true,
        methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
        allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-Id', 'Idempotency-Key'],
        exposedHeaders: ['X-Request-Id']
    }));
    app.use(requestContext);
    app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = Buffer.from(buf); } }))
    app.use(bodyParser.json());
    app.use(cookieParser());
    app.use(passport.initialize());
    app.use('/uploads', express.static(uploadsDir));
    app.use(express.static(path.join(__dirname, 'public')));
    app.use(helmet());

    app.get('/api/health', async (req, res) => {
        const mongoOk = mongoose.connection.readyState === 1;
        const redisOk = isRedisAvailable();
        let queueChecks = { status: redisOk ? 'ok' : 'unavailable' };
        if (redisOk) {
            try {
                const counts = await Promise.race([
                    caReminderQueue.getJobCounts(),
                    new Promise((_, reject) => setTimeout(() => reject(new Error('queue check timed out')), 1500))
                ]);
                queueChecks = { status: 'ok', ...counts };
            } catch (error) {
                queueChecks = { status: 'unavailable', error: error?.message || String(error) };
            }
        }

        const healthy = mongoOk && redisOk;
        res.status(healthy ? 200 : 503).json({
            status: healthy ? 'ok' : 'degraded',
            requestId: req.id,
            env: process.env.APP_ENV || process.env.NODE_ENV || 'development',
            version: process.env.APP_VERSION || '1.0.0',
            uptimeSeconds: Math.round(process.uptime()),
            checks: {
                mongodb: mongoOk ? 'ok' : 'unavailable',
                redis: redisOk ? 'ok' : 'unavailable',
                queue: queueChecks,
                storage: isStorageConfigured() ? 'ok' : 'not-configured'
            },
            jobs: jobCounters(),
            legacyRoutes: legacyEnabled ? 'enabled' : 'disabled'
        });
    });

    dnsReadyPromise
        .then(() => mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/ai-agent'))
        .then(() => {
            console.log(`Worker ${process.pid}: MongoDB connected`);
            if (legacyEnabled) {
                import('./workers/batchCallProcessor.js')
                    .then(() => console.log('[Server] Batch-call queue worker initialised'))
                    .catch(err => console.error('[Server] Failed to load queue worker:', err));
                import('./workers/whatsappCampaignProcessor.js')
                    .then(() => console.log('[Server] WhatsApp campaign worker initialised'))
                    .catch(err => console.error('[Server] Failed to load WhatsApp campaign worker:', err));
                import('./workers/fbLeadProcessor.js')
                    .then(() => console.log('[Server] FB instant-lead worker initialised'))
                    .catch(err => console.error('[Server] Failed to load FB lead worker:', err));
                import('./workers/masterDataImportProcessor.js')
                    .then(() => console.log('[Server] Master-data import worker initialised'))
                    .catch(err => console.error('[Server] Failed to load master-data import worker:', err));

                startCallbackScheduler();
                startRetryScheduler();
                startRecurringScheduler();
                startStaleBatchSweeper();
                startFbLeadScheduler();
                startAppointmentReminders();
                startConfirmationCalls();
            } else {
                console.log('[Server] Bulk campaigns and legacy schedulers disabled; core agent, test-call, history, and WhatsApp CRM routes remain available.');
            }

            import('./workers/caReminderProcessor.js')
                .then(() => console.log('[Server] CA reminder worker initialised'))
                .catch(err => console.error('[Server] Failed to load CA reminder worker:', err));

            import('./workers/caWorkflowProcessor.js')
                .then(() => console.log('[Server] CA workflow worker initialised'))
                .catch(err => console.error('[Server] Failed to load CA workflow worker:', err));

            import('./workers/caOperationProcessor.js')
                .then(() => console.log('[Server] CA operation worker initialised'))
                .catch(err => console.error('[Server] Failed to load CA operation worker:', err));

            import('./workers/caWebhookProcessor.js')
                .then(() => console.log('[Server] CA webhook worker initialised'))
                .catch(err => console.error('[Server] Failed to load CA webhook worker:', err));

            import('./workers/whatsappCampaignProcessor.js')
                .then(() => console.log('[Server] WhatsApp campaign worker initialised'))
                .catch(err => console.error('[Server] Failed to load WhatsApp campaign worker:', err));

            startCaReminderScheduler();
            startCaWorkflowScheduler();
            startCaOperationScheduler();
            startCaInboundMediaSweeper();
            const settleUsage = () => reconcileUsage().catch((err) => console.error('[Billing] Usage reconciliation failed:', err.message));
            settleUsage();
            setInterval(settleUsage, 5 * 60_000);
            const watchWallets = () => watchBatchWallets().then((paused) => {
              if (paused > 0) console.log(`[Billing] Auto-paused ${paused} batch(es): insufficient credits.`);
            }).catch((err) => console.error('[Billing] Batch watchdog failed:', err.message));
            setInterval(watchWallets, 60_000);
        })
        .catch(err => console.error(`Worker ${process.pid}: MongoDB connection error:`, err));

    const mount = (path, router, { legacy = false } = {}) => {
        if (legacy && !legacyEnabled) {
            app.use(path, legacyRouteDisabled);
            return;
        }
        app.use(path, router);
    };

    mount('/api/password', passwordRoutes);
    mount('/api/auth', authRoutes);
    mount('/api/auth', googleAuthRoutes);
    mount('/api/configuration-blueprints', configurationBlueprintRoutes, { legacy: true });
    mount('/api/assistants', assistantRoutes, { legacy: true });
    // Keep the focused AI agent builder, test-call, and history surfaces online.
    // Bulk campaigns and their workers remain behind LEGACY_ROUTES_ENABLED.
    mount('/api/telephony', telephonyRoutes);
    mount('/api/knowledge-base', knowledgeBaseRoutes);
    mount('/api/flow', flowRoutes);
    mount('/api/vector-store', vectorStoreRoutes);
    mount('/api/provider-config', providerConfigRoutes);
    mount('/api/batch-calls', batchCallRoutes, { legacy: true });
    mount('/api/call-logs', callLogsRoute);
    mount('/api/recordings', recordingRoutes, { legacy: true });
    mount('/api/contact-us', contactRoutes);
    mount('/api/vector-store-provider', vectorStoreProviderRoutes, { legacy: true });
    mount('/api/sip-trunks', sipTrunkRoutes, { legacy: true });
    mount('/api/inbound-configurations', inboundConfigurationRoutes, { legacy: true });
    mount('/api/redash', redashRoutes, { legacy: true });
    mount('/api/campaign', campaignRoutes, { legacy: true });
    mount('/api/problems', problemRoutes, { legacy: true });
    mount('/api/internal', internalRoutes, { legacy: true });
    mount('/api/dnc', dncRoutes, { legacy: true });
    mount('/api/holidays', holidayRoutes, { legacy: true });
    mount('/api/credentials', credentialRoutes, { legacy: true });
    mount('/api/consents', consentRoutes, { legacy: true });
    mount('/api/meta-whatsapp', metaWhatsAppRoutes, { legacy: true });
    // WhatsApp conversation + onboarding endpoints stay on: the CA client
    // workspace uses them for document chat and account connection.
    mount('/api/whatsapp/webhook', whatsappWebhookRoutes);
    mount('/api/whatsapp/flows', whatsappFlowPublicRoutes);
    mount('/api/whatsapp', whatsappRoutes);
    mount('/api/facebook-leads', facebookLeadRoutes, { legacy: true });
    mount('/api/voices', voiceCloneRoutes, { legacy: true });
    mount('/api/train', trainRoutes, { legacy: true });
    mount('/api/billing', billingRoutes);
    mount('/api/audio-assets', audioAssetRoutes, { legacy: true });
    mount('/api/appointments', appointmentRoutes, { legacy: true });
    mount('/api/ca-enquiry', caEnquiryRoutes);
    mount('/api/ca-proposals', caProposalResponseRoutes);
    mount('/api/ca-payment-webhook', caPaymentWebhookRoutes);
    mount('/api/ca-portal', caPortalAuthRoutes);
    mount('/api/ca/v1', caPublicApiRoutes);
    mount('/api/ca', caRoutes);
    mount('/api/master-data', masterDataRoutes, { legacy: true });

    app.use((err, req, res, next) => {
        if (err instanceof ErrorHandler) {
            if (err.statusCode >= 500) {
                captureError(err, { scope: 'http', method: req.method, path: req.originalUrl?.split('?')[0] });
            } else {
                // Expected client errors (auth, validation) stay out of error tracking.
                logger.warn('request_rejected', { status: err.statusCode, message: err.message });
            }
            return res.status(err.statusCode).json({
                success: false,
                message: err.message,
                statusCode: err.statusCode,
                requestId: req.id
            });
        }

        captureError(err, { scope: 'http', method: req.method, path: req.originalUrl?.split('?')[0] });

        res.status(500).json({
            success: false,
            message: 'Something went wrong!',
            requestId: req.id
        });
    });

    initializeWebSocketServer(server);

    // Use server.listen instead of app.listen
    server.listen(PORT, '0.0.0.0', () => {
        console.log(`Worker ${process.pid} started on port ${PORT}`);
        console.log(`WebSocket server is ready for connections`);
    });
}
