import Queue from 'bull';
import dotenv from 'dotenv';
import BatchCall from '../models/BatchCall.js';

dotenv.config();

const redisConfig = {
    redis: {
        port: parseInt(process.env.REDIS_PORT) || 6379,
        host: process.env.REDIS_HOST || 'localhost',
        password: process.env.REDIS_PASSWORD,
        username: process.env.REDIS_USERNAME,
        retryStrategy: (times) => {
            const delay = Math.min(Math.pow(2, times) * 1000, 5000);
            return delay;
        },
        connectTimeout: 15000,
        tls: process.env.REDIS_TLS === 'true' ? { rejectUnauthorized: false } : undefined
    },
    settings: {
        retryProcessDelay: 5000,
        lockRenewTime: 15000
    }
};

export const batchCallQueue = new Queue('batchCalls', redisConfig, {
    defaultJobOptions: {
        attempts: 3,
        backoff: {
            type: 'exponential',
            delay: 5000
        },
        removeOnComplete: 43200,
        removeOnFail: 86400,
        timeout: 120000,
    },
    settings: {
        stalledInterval: 60000,
        maxStalledCount: 1,
        drainDelay: 1000,
        lockRenewTime: 30000
    }
});

export const fbLeadQueue = new Queue('fbInstantLeads', redisConfig, {
    defaultJobOptions: {
        attempts: 1,
        removeOnComplete: 43200,
        removeOnFail: 86400,
        timeout: 120000,
    },
    limiter: {
        max: Number(process.env.FB_LEAD_QUEUE_MAX_PER_MIN || 30),
        duration: 60000,
    },
});

fbLeadQueue.on('failed', (job, error) => {
    console.error('[FBLeadQueue] Job failed:', job?.id, error?.message);
});

export const whatsappCampaignQueue = new Queue('whatsappCampaigns', redisConfig, {
    defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: 43200,
        removeOnFail: 86400,
        timeout: 300000,
    },
});

export const masterDataQueue = new Queue('masterDataImports', redisConfig, {
    defaultJobOptions: {
        attempts: 2,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: 43200,
        removeOnFail: 604800,
        timeout: 900000,
    },
});


export const caReminderQueue = new Queue('caReminders', redisConfig, {
    defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 60000 },
        removeOnComplete: true,
        removeOnFail: 200,
        timeout: 120000,
    },
});

caReminderQueue.on('error', (error) => {
    console.error('[CAReminderQueue] error:', error.message);
});

export const caWorkflowQueue = new Queue('caWorkflows', redisConfig, {
    defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: 100,
        removeOnFail: 200,
        timeout: 120000,
    },
});

export const caOperationQueue = new Queue('caOperations', redisConfig, {
    defaultJobOptions: {
        attempts: 2,
        backoff: { type: 'exponential', delay: 15000 },
        removeOnComplete: 200,
        removeOnFail: 500,
        timeout: 120000,
    },
});

export const caWebhookQueue = new Queue('caWebhooks', redisConfig, {
    defaultJobOptions: {
        attempts: 5,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: 500,
        removeOnFail: 1000,
        timeout: 20000,
    },
});

caWorkflowQueue.on('error', (error) => {
    console.error('[CAWorkflowQueue] error:', error.message);
});

caOperationQueue.on('error', (error) => {
    console.error('[CAOperationQueue] error:', error.message);
});

caWebhookQueue.on('error', (error) => {
    console.error('[CAWebhookQueue] error:', error.message);
});

batchCallQueue.on('ready', () => {
    console.log('[Queue] Bull connected');
});

batchCallQueue.on('error', (error) => {
    console.error('[Queue] Bull error:', error.message);
});

batchCallQueue.on('completed', (job, result) => {
    console.log('[Queue] Job completed:', job.id, result);
});

batchCallQueue.on('failed', (job, error) => {
    console.error('[Queue] Job failed:', job.id, error.message);
});

batchCallQueue.on('stalled', async (job) => {
    try {
        console.warn('[Queue] Job stalled:', job.id);
        
        if (job.data.batchCallId) {
            try {
                const batchCall = await BatchCall.findById(job.data.batchCallId);
                if (batchCall && batchCall.status === 'processing') {
                    await BatchCall.findByIdAndUpdate(
                        job.data.batchCallId,
                        {
                            status: 'failed',
                            failedAt: new Date(),
                            errorMessage: 'Job stalled due to timeout'
                        },
                        { timeout: 20000 }
                    );
                }
            } catch (dbError) {
                console.error('[Queue] Failed to update batch call for stalled job:', dbError);
            }
        }
    } catch (error) {
        console.error(`[Queue] Error handling stalled job ${job?.id}:`, error.message);
    }
});

masterDataQueue.on('failed', (job, error) => {
    console.error('[MasterDataQueue] Job failed:', job?.id, error?.message);
});

export default {
    batchCallQueue,
    whatsappCampaignQueue,
    fbLeadQueue,
    masterDataQueue,
    caReminderQueue,
    caWorkflowQueue,
    caOperationQueue,
    getQueue: () => batchCallQueue
};
