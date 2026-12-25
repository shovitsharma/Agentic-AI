import mongoose from "mongoose";
import BatchCall from "../models/BatchCall.js";
import { ErrorHandler } from "../errors/ErrorHandler.js";
import cloudinary from "../config/cloudinary.js";
import XLSX from 'xlsx';
import { batchCallQueue } from "../config/queue.js";
import { processBatchCall } from "../workers/batchCallProcessor.js";
import Contact from "../models/Contact.js";
import DncEntry from "../models/DncEntry.js";
import Flow from "../models/Flow.js";
import SipTrunk from "../models/SipTrunk.js";
import Campaign from "../models/Campaign.js";
import axios from "axios";
import CallLog from "../models/CallLogs.js";
import { agentServiceUrl } from '../config/agentService.js';
import { normalizePhoneNumber } from '../utils/phone.js';
import { assertSufficientCredits, budgetForCall } from './billingController.js';
import { getRecentlyCalledPhones } from '../utils/dialGates.js';


/**
 * Confirm a batch belongs to the caller before acting on it.
 *
 * pause/resume/stop take the batch id straight from the request body and
 * summary takes it from the path; without this they would let any authenticated
 * user control or read any batch in the system. Returns the batch, or null
 * after having already answered with 404.
 */
const findOwnedBatch = async (batchCallId, req, res) => {
    if (!batchCallId) {
        res.status(400).json({ success: false, message: "batch_session_id is required" });
        return null;
    }
    if (!mongoose.Types.ObjectId.isValid(batchCallId)) {
        res.status(404).json({ success: false, message: "Batch call not found or access denied" });
        return null;
    }

    const batchCall = await BatchCall.findOne({ _id: batchCallId, owner: req.user._id }).lean();
    if (!batchCall) {
        res.status(404).json({ success: false, message: "Batch call not found or access denied" });
        return null;
    }
    return batchCall;
};

const parseScheduledDateTime = (scheduledDateTime) => {
    if (!scheduledDateTime) {
        return null;
    }

    try {
        const parsedDate = new Date(scheduledDateTime);
        if (isNaN(parsedDate.getTime())) return null;

        const minTime = new Date(Date.now() + 30000);
        if (parsedDate <= minTime) return null;

        return parsedDate;
    } catch (error) {
        return null;
    }
};



const extractPhoneNumbersAndDataFromBuffer = (buffer) => {
    try {
        const workbook = XLSX.read(buffer, { type: 'buffer' });
        const sheet = workbook.Sheets[workbook.SheetNames[0]];
        const data = XLSX.utils.sheet_to_json(sheet);

        const questionsSheet = workbook.Sheets[workbook.SheetNames[1]];
        const rawQuestionRows = questionsSheet ? XLSX.utils.sheet_to_json(questionsSheet) : [];
        const questionKey = rawQuestionRows.length > 0
                ? Object.keys(rawQuestionRows[0]).find(k => k.trim().toLowerCase() === "questions")
                : null;

        const questions = questionKey
                ? rawQuestionRows.map(row => row[questionKey]).filter(q => q)
                : [];


        const contactsData = [];

        data.forEach((row, index) => {
            let phoneNumber = null;
            let dynamicData = {};

            Object.entries(row).forEach(([key, value]) => {
                if (value !== null && value !== undefined && value !== '') {
                    const normalized = !phoneNumber ? normalizePhoneNumber(value) : null;

                    if (normalized) {
                        phoneNumber = normalized;
                    } else {
                        const cleanKey = key.toString().trim();
                        
                        let processedValue = value;
                        
                        if (typeof value === 'string') {
                            const trimmedValue = value.trim();
                            
                            if (trimmedValue.toLowerCase() === 'true') {
                                processedValue = true;
                            } else if (trimmedValue.toLowerCase() === 'false') {
                                processedValue = false;
                            }
                            else if (!isNaN(trimmedValue) && !isNaN(parseFloat(trimmedValue)) && trimmedValue !== '') {
                                if (trimmedValue.includes('.')) {
                                    processedValue = parseFloat(trimmedValue);
                                } else {
                                    processedValue = parseInt(trimmedValue, 10);
                                }
                            }
                            else if ((trimmedValue.startsWith('[') && trimmedValue.endsWith(']')) || 
                                    (trimmedValue.startsWith('{') && trimmedValue.endsWith('}'))) {
                                try {
                                    processedValue = JSON.parse(trimmedValue);
                                } catch (e) {
                                    processedValue = trimmedValue;
                                }
                            }
                            else {
                                processedValue = trimmedValue;
                            }
                        }
                        else {
                            processedValue = value;
                        }
                        
                        dynamicData[cleanKey] = processedValue;
                    }
                }
            });

            if (phoneNumber) {
                dynamicData.questions = questions
                contactsData.push({
                    phoneNumber,
                    dynamicData: dynamicData,
                    rowIndex: index + 1
                });
            }
        });

        return {
            contacts: contactsData,
            phoneNumbers: contactsData.map(contact => contact.phoneNumber),
            totalContacts: contactsData.length
        };
    } catch (error) {
        console.error('Excel processing error:', error);
        throw new Error(`Failed to process CSV or Excel file: ${error.message}`);
    }
};

const createBatchCall = async (req, res) => {
    const requestStartedAt = Date.now();
    try {
        const { agentId, scheduledDateTime, campaignId,batchName, consentConfirmed } = req.body;
        const files = req.files;

        if (!req.user || !req.user._id) {
            return res.status(403).json({
                success: false,
                message: "User authentication required"
            });
        }

        await assertSufficientCredits(req.user._id);

        // Scope both lookups to the caller. Previously these were unscoped
        // findById calls whose result was dereferenced immediately, so a bad or
        // foreign id crashed with a TypeError (500) instead of being refused.
        if (!mongoose.Types.ObjectId.isValid(agentId) || !mongoose.Types.ObjectId.isValid(campaignId)) {
            return res.status(404).json({ success: false, message: "Agent or campaign not found" });
        }

        const agentData = await Flow.findOne({ _id: agentId, user_id: req.user._id });
        if (!agentData) {
            return res.status(404).json({ success: false, message: "Agent not found or access denied" });
        }
        const agentDisplayName = agentData.flow_id;
        await budgetForCall(req.user._id, agentData);

        const campaign = await Campaign.findOne({ _id: campaignId, owner: req.user._id });
        if (!campaign) {
            return res.status(404).json({ success: false, message: "Campaign not found or access denied" });
        }

        // Telemarketing consent proof: the campaign carries it from an earlier
        // launch, or the launcher confirms it now (server-stamped, auditable).
        if (!campaign.consent?.confirmed) {
            if (consentConfirmed !== true && consentConfirmed !== 'true') {
                return res.status(400).json({
                    success: false,
                    message: "Confirm that these contacts consented to receive calls before launching."
                });
            }
            campaign.consent = { confirmed: true, confirmedAt: new Date(), confirmedBy: req.user._id };
            await campaign.save();
        }

        const userEmail = req.user.email;
        const sip_trunk_id =await SipTrunk.getSipTrunkIdByEmail(userEmail);

        if (!files || !Array.isArray(files) || files.length === 0) {
            return res.status(400).json({
                success: false,
                message: "Please upload at least one CSV or Excel file"
            });
        }

        const parsedScheduledDateTime = parseScheduledDateTime(scheduledDateTime);
        const preflightFinishedAt = Date.now();

        let allContactsData = [];

        const documents = await Promise.all(files.map(async (file) => {
            try {
                const extractedData = extractPhoneNumbersAndDataFromBuffer(file.buffer);
                
                const contactsWithFileRef = extractedData.contacts.map(contact => ({
                    ...contact,
                    sourceFile: file.originalname
                }));
                
                allContactsData = [...allContactsData, ...contactsWithFileRef];

                const b64 = Buffer.from(file.buffer).toString('base64');
                const dataURI = `data:${file.mimetype};base64,${b64}`;

                const result = await cloudinary.uploader.upload(dataURI, {
                    folder: 'batch-calls',
                    resource_type: 'raw',
                    format: 'xlsx'
                });

                return {
                    filename: file.originalname,
                    filepath: result.secure_url,
                    public_id: result.public_id,
                    fileSize: file.size,
                    fileType: file.mimetype,
                    contactsCount: extractedData.totalContacts
                };
            } catch (error) {
                console.error('File processing error:', error);
                throw new ErrorHandler(400, `Error processing file ${file.originalname}: ${error.message}`);
            }
        }));
        const uploadFinishedAt = Date.now();

        if (allContactsData.length === 0) {
            return res.status(400).json({
                success: false,
                message: "No valid phone numbers found in the CSV or Excel files"
            });
        }

        // De-duplicate by normalized number (keep first occurrence). Retries and
        // callbacks intentionally clone contacts later, so no unique DB index —
        // suppression happens here, once, at ingest.
        const seenNumbers = new Set();
        const uniqueContactsData = [];
        let duplicatesSkipped = 0;
        for (const contact of allContactsData) {
            if (seenNumbers.has(contact.phoneNumber)) {
                duplicatesSkipped += 1;
                continue;
            }
            seenNumbers.add(contact.phoneNumber);
            uniqueContactsData.push(contact);
        }
        allContactsData = uniqueContactsData;

        // Opt-out suppression, first pass (checked again right before dialing).
        let dncSkipped = 0;
        let recentlyCalledSkipped = 0;
        if (allContactsData.length > 0) {
            const numbers = allContactsData.map(c => c.phoneNumber);
            const [blocked, recent] = await Promise.all([
                DncEntry.find({
                    owner: req.user._id,
                    phone: { $in: numbers }
                }).select('phone').lean(),
                campaign.recencyDays > 0
                    ? getRecentlyCalledPhones(req.user._id, numbers, campaign.recencyDays)
                    : Promise.resolve(new Set())
            ]);
            if (blocked.length > 0) {
                const blockedSet = new Set(blocked.map(b => b.phone));
                const before = allContactsData.length;
                allContactsData = allContactsData.filter(c => !blockedSet.has(c.phoneNumber));
                dncSkipped = before - allContactsData.length;
            }
            if (recent.size > 0) {
                const before = allContactsData.length;
                allContactsData = allContactsData.filter((contact) => !recent.has(contact.phoneNumber));
                recentlyCalledSkipped = before - allContactsData.length;
            }
        }

        if (allContactsData.length === 0) {
            return res.status(400).json({
                success: false,
                message: "No dialable contacts left after do-not-call and recently-called filtering",
                dncSkipped,
                recentlyCalledSkipped
            });
        }

        // Rerun guard: same name + same contact set launched in the last
        // 30 minutes is almost always a double-click or an accidental rerun
        // (e.g. two "new lead 3" twins 8 minutes apart). Refuse with 409 and
        // the existing batch id unless the caller passes allowDuplicate.
        const { allowDuplicate } = req.body;
        if (allowDuplicate !== true && allowDuplicate !== 'true') {
            const resolvedName = batchName || campaign.campaignName;
            const numbers = [...new Set(allContactsData.map((c) => c.phoneNumber))].sort();
            const recent = await BatchCall.find({
                owner: req.user._id,
                batchName: resolvedName,
                createdAt: { $gte: new Date(Date.now() - 30 * 60_000) },
            }).select('_id batchName phoneNumbers createdAt').sort({ createdAt: -1 }).limit(5).lean();
            const twin = recent.find((b) => {
                const prev = [...new Set((b.phoneNumbers || []).map(String))].sort();
                return prev.length === numbers.length && prev.every((p, i) => p === numbers[i]);
            });
            if (twin) {
                return res.status(409).json({
                    success: false,
                    code: 'DUPLICATE_BATCH',
                    message: `You already launched "${resolvedName}" with the same contacts. Run again anyway?`,
                    data: { batchCallId: String(twin._id), batchName: twin.batchName, createdAt: twin.createdAt },
                });
            }
        }

        const filteringFinishedAt = Date.now();
        const batchCall = await BatchCall.create({
            batchName: batchName || campaign.campaignName,
            campaignName: campaign.campaignName,
            documents,
            owner: req.user._id,
            campaignId,
            agentId,
            sipTrunkId: sip_trunk_id || '',
            scheduledDateTime: parsedScheduledDateTime,
            totalContacts: allContactsData.length,
            phoneNumbers: allContactsData.map(contact => contact.phoneNumber),
            status: parsedScheduledDateTime ? 'scheduled' : 'processing'
        });
        const batchCreatedAt = Date.now();
        console.log('Creating batch call');

        const contactRecords = allContactsData.map(contact => ({
            campaignId:campaignId,
            campaignName: campaign.campaignName,
            agentDisplayName:agentDisplayName,
            batchCallId: batchCall._id,
            owner: req.user._id,
            agentId,
            phoneNumber: contact.phoneNumber,
            dynamicData: contact.dynamicData,
            sourceFile: contact.sourceFile,
            rowIndex: contact.rowIndex,
            scheduledDateTime: parsedScheduledDateTime,
            status: 'pending',
            createdAt: new Date()
        }));

        const insertedContacts = await Contact.insertMany(contactRecords);
        const contactsCreatedAt = Date.now();
        
        console.log(`Created ${insertedContacts.length} contacts`);
        console.log(`[BATCH-TIMING] batch=${batchCall._id} preflight_ms=${preflightFinishedAt - requestStartedAt} upload_ms=${uploadFinishedAt - preflightFinishedAt} filtering_ms=${filteringFinishedAt - uploadFinishedAt} batch_write_ms=${batchCreatedAt - filteringFinishedAt} contact_write_ms=${contactsCreatedAt - batchCreatedAt}`);

        let jobConfig = {
            attempts: 1,
            backoff: {
                type: 'exponential',
                delay: 2000
            }
        };

        if (parsedScheduledDateTime) {
            const scheduledTime = parsedScheduledDateTime.getTime();
            const currentTime = Date.now();
            const delay = scheduledTime - currentTime;

            if (delay > 0) {
                jobConfig.delay = delay;
            console.log(`Scheduling job with ${Math.round(delay/1000)}s delay`);
            } else {
                console.log('No delay needed, executing immediately');
            }
        } else {
            console.log('No schedule time provided, executing immediately');
        }

        const jobData = {
            sip_trunk_id,
            agentId,
            campaignId: campaignId,
            batchName,
            batchCallId: batchCall._id.toString(),
            userId: req.user._id.toString(),
            scheduledDateTime: parsedScheduledDateTime ? parsedScheduledDateTime.toISOString() : null,
            totalContacts: allContactsData.length,
            createdAt: new Date().toISOString()
        };

        let job = null;
        if (parsedScheduledDateTime) {
            try {
                job = await batchCallQueue.add('processBatchCall', jobData, jobConfig);
            } catch (queueError) {
                throw new Error('Failed to queue batch call: ' + queueError.message);
            }
        } else {
            try {
                job = { id: `immediate-${batchCall._id}` };
                await processBatchCall({ id: job.id, data: jobData });
            } catch (execError) {
                throw new Error('Failed to process batch call: ' + execError.message);
            }
        }

        console.log(`[BATCH-TIMING] batch=${batchCall._id} accepted_ms=${Date.now() - requestStartedAt} handoff_ms=${Date.now() - contactsCreatedAt}`);
        return res.status(201).json({
            success: true,
            message: parsedScheduledDateTime ? "Batch call scheduled successfully" : "Batch call executed immediately",
            data: {
                ...batchCall.toObject(),
                totalContacts: allContactsData.length,
                contactsCreated: insertedContacts.length,
                duplicatesSkipped,
                dncSkipped,
                recentlyCalledSkipped,
                scheduledFor: parsedScheduledDateTime ? parsedScheduledDateTime.toISOString() : "immediate",
                jobId: job.id,
                documentsProcessed: documents.length
            }
        });
    } catch (error) {
        console.error('Error in createBatchCall:', error);
        return res.status(500).json({
            success: false,
            message: error.message || "Internal server error"
        });
    }
};

// Saved-list import: contacts (phone + variables) of one past batch session,
// owner-scoped. Powers "import from existing lead list" in campaign setup.
const getContactsByBatch = async (req, res) => {
    try {
        const batch = await BatchCall.findOne({ _id: req.params.batchCallId, owner: req.user._id })
            .select('_id')
            .lean();
        if (!batch) {
            return res.status(404).json({ success: false, message: 'Batch not found' });
        }
        const contacts = await Contact.find({ batchCallId: batch._id })
            .select('phoneNumber dynamicData')
            .sort({ rowIndex: 1 })
            .lean();
        return res.status(200).json({ success: true, data: contacts });
    } catch (error) {
        console.error('Error fetching batch contacts:', error);
        return res.status(500).json({ success: false, message: 'Server Error' });
    }
};

const getQueueStatus = async (req, res) => {
    try {
        const [waiting, active, delayed, completed, failed] = await Promise.all([
            batchCallQueue.getWaiting(),
            batchCallQueue.getActive(),
            batchCallQueue.getDelayed(),
            batchCallQueue.getCompleted(),
            batchCallQueue.getFailed()
        ]);

        const owned = (job) => String(job?.data?.userId || job?.data?.owner || '') === String(req.user._id);
        const ownedWaiting = waiting.filter(owned);
        const ownedActive = active.filter(owned);
        const ownedDelayed = delayed.filter(owned);
        const ownedCompleted = completed.filter(owned);
        const ownedFailed = failed.filter(owned);
        const delayedDetails = ownedDelayed.map(job => {
            const jobCreatedAt = job.timestamp || Date.now();
            const jobDelay = job.opts?.delay || 0;
            const willExecuteAt = new Date(jobCreatedAt + jobDelay);
            const timeRemaining = Math.max(0, Math.round((willExecuteAt.getTime() - Date.now())/1000));

            return {
                id: job.id,
                data: job.data,
                createdAt: new Date(jobCreatedAt),
                delay: jobDelay,
                willExecuteAt: willExecuteAt,
                timeRemainingSeconds: timeRemaining,
                scheduledDateTime: job.data.scheduledDateTime
            };
        });

        return res.status(200).json({
            success: true,
            data: {
                waiting: ownedWaiting.length,
                active: ownedActive.length,
                delayed: ownedDelayed.length,
                completed: ownedCompleted.length,
                failed: ownedFailed.length,
                delayedJobs: delayedDetails,
                currentTime: new Date().toISOString()
            }
        });
    } catch (error) {
        console.error('Error fetching queue status:', error);
        return res.status(error.statusCode || 500).json({
            success: false,
            message: "Failed to fetch queue status"
        });
    }
};



const forceProcessJobs = async (req, res) => {
    try {
        const [waiting, active] = await Promise.all([
            batchCallQueue.getWaiting(),
            batchCallQueue.getActive()
        ]);

        if (waiting.length === 0) {
            return res.json({ success: true, message: 'No waiting jobs', data: { waiting: 0, active: active.length } });
        }

        const results = [];

        for (const job of waiting) {
            try {
                const result = await processBatchCall(job);
                await job.moveToCompleted(result, true);
                results.push({ jobId: job.id, status: 'completed' });
            } catch (error) {
                await job.moveToFailed(error, true);
                results.push({ jobId: job.id, status: 'failed', error: error.message });
            }
        }

        res.json({ success: true, message: `Processed ${results.length} jobs`, data: { results } });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Failed to force process', error: error.message });
    }
};

const nuclearCleanQueue = async (req, res) => {
    try {
        await batchCallQueue.pause();

        try {
            const redis = batchCallQueue.client;
            const keys = await redis.keys('bull:batchCallQueue:*');
            if (keys.length > 0) {
                await redis.del(...keys);
            }
        } catch (e) {}

        try {
            await Promise.allSettled([
                batchCallQueue.clean(0, 'completed'),
                batchCallQueue.clean(0, 'failed'),
                batchCallQueue.clean(0, 'active'),
                batchCallQueue.clean(0, 'waiting'),
                batchCallQueue.clean(0, 'delayed')
            ]);
        } catch (e) {}

        await new Promise(resolve => setTimeout(resolve, 2000));

        res.json({ success: true, message: 'Queue cleaned' });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
};

const pauseBatchCall = async (req, res) => {
    try {
        const { batchSessionId } = req.body;

        if (!await findOwnedBatch(batchSessionId, req, res)) return;

        const pythonServiceUrl = agentServiceUrl();

        const response = await axios.post(
            `${pythonServiceUrl}/telephony/batch/pause/${batchSessionId}`,
            null,
            {
                headers: { 'Content-Type': 'application/json' },
                timeout: 30000
            }
        );

        await BatchCall.updateOne({ _id: batchSessionId, owner: req.user._id }, {
            $set: { status: 'paused', pausedAt: new Date() }
        });

        return res.status(200).json({
            success: true,
            data: response.data
        });
    } catch (error) {
        console.error('Error pausing batch call:', error.response?.data || error.message);
        return res.status(error.response?.status || 500).json({
            success: false,
            message: error.response?.data?.detail || error.message || "Failed to pause batch call"
        });
    }
};

const resumeBatchCall = async (req, res) => {
    try {
        const { batchSessionId } = req.body;

        if (!await findOwnedBatch(batchSessionId, req, res)) return;

        // Re-gate on resume: the wallet may have drained while parked.
        // Re-stamp the per-call cap too, so the python session picks up the
        // post-top-up budget instead of the stale start-time one.
        try {
            await assertSufficientCredits(req.user._id);
            const batch = await BatchCall.findOne({ _id: batchSessionId, owner: req.user._id }).select('agentId').lean();
            const flow = batch?.agentId ? await Flow.findById(batch.agentId).lean() : null;
            if (flow) {
                const budget = await budgetForCall(req.user._id, flow);
                await BatchCall.updateOne(
                    { _id: batchSessionId, owner: req.user._id },
                    { $set: { maxDurationMinutes: budget.cappedMinutes } }
                );
            }
        } catch (e) {
            const status = e?.statusCode === 402 ? 402 : 500;
            return res.status(status).json({ success: false, message: e?.statusCode === 402 ? 'Insufficient credits. Top up to resume this batch.' : 'Billing temporarily unavailable. Retry resume.' });
        }

        const pythonServiceUrl = agentServiceUrl();

        const response = await axios.post(
            `${pythonServiceUrl}/telephony/batch/resume/${batchSessionId}`,
            null,
            {
                headers: { 'Content-Type': 'application/json' },
                timeout: 30000
            }
        );

        await BatchCall.updateOne({ _id: batchSessionId, owner: req.user._id }, {
            $set: { status: 'running' }, $unset: { pausedAt: 1 }
        });

        return res.status(200).json({
            success: true,
            data: response.data
        });
    } catch (error) {
        console.error('Error resuming batch call:', error.response?.data || error.message);
        return res.status(error.response?.status || 500).json({
            success: false,
            message: error.response?.data?.detail || error.message || "Failed to resume batch call"
        });
    }
};

const stopBatchCall = async (req, res) => {
    try {
        const { batchSessionId } = req.body;

        if (!await findOwnedBatch(batchSessionId, req, res)) return;

        const pythonServiceUrl = agentServiceUrl();

        const response = await axios.post(
            `${pythonServiceUrl}/telephony/batch/stop/${batchSessionId}`,
            null,
            {
                headers: { 'Content-Type': 'application/json' },
                timeout: 30000
            }
        );

        await BatchCall.updateOne({ _id: batchSessionId, owner: req.user._id }, {
            $set: { status: 'stopped', stoppedAt: new Date(), errorMessage: 'Stopped by user' }
        });

        return res.status(200).json({
            success: true,
            data: response.data
        });
    } catch (error) {
        // If Python doesn't have it active in-memory (e.g. server restarted or already finished), update DB directly
        if (error.response?.status === 404) {
            await BatchCall.updateOne({ _id: req.body?.batchSessionId, owner: req.user._id }, {
                $set: { status: 'stopped', stoppedAt: new Date(), errorMessage: 'Stopped by user' }
            });
            return res.status(200).json({
                success: true,
                message: "Batch was not actively running in memory; marked as stopped in database."
            });
        }
        console.error('Error stopping batch call:', error.response?.data || error.message);
        return res.status(error.response?.status || 500).json({
            success: false,
            message: error.response?.data?.detail || error.message || "Failed to stop batch call"
        });
    }
};


 
const getAllBatchSessions = async (req, res) => {
    try {
        if (!req.user || !req.user._id) {
            return res.status(403).json({
                success: false,
                message: "User authentication required"
            });
        }

        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 10));
        const skip = (page - 1) * limit;

        const query = { owner: req.user._id };
        const sort = { createdAt: -1 };

        const [data, totalCount] = await Promise.all([
            BatchCall.find(query)
                .select('-phoneNumbers -processedPhoneNumbers -documents')
                .sort(sort)
                .skip(skip)
                .limit(limit)
                .populate('campaignId', 'campaignName')
                .populate('agentId', 'flow_id')
                .lean(),
            BatchCall.countDocuments(query)
        ]);

        const sanitizedData = data.map(batch => ({
            ...batch,
            phoneNumbers: [],
            processedPhoneNumbers: [],
            documents: []
        }));

        return res.status(200).json({
            success: true,
            data: sanitizedData,
            pagination: {
                currentPage: page,
                totalPages: Math.ceil(totalCount / limit),
                totalCount,
                limit,
                hasNextPage: page < Math.ceil(totalCount / limit),
                hasPrevPage: page > 1
            }
        });
    } catch (error) {
        console.error('Error fetching batch calls:', error);
        return res.status(error.statusCode || 500).json({
            success: false,
            message: error.message || "Failed to fetch batch calls"
        });
    }
};
const getBatchSessionById = async (req, res) => {
    try {
        if (!req.user || !req.user._id) {
            return res.status(403).json({
                success: false,
                message: "User authentication required"
            });
        }

        const { id } = req.params;

        if (!id) {
            return res.status(400).json({
                success: false,
                message: "Batch call ID is required"
            });
        }

        const batchCall = await BatchCall.findOne({
            _id: id,
            owner: req.user._id
        })
        .select('-phoneNumbers -processedPhoneNumbers -documents')
        .populate('campaignId', 'campaignName')
        .populate('agentId', 'flow_id')
        .lean();

        if (!batchCall) {
            return res.status(404).json({
                success: false,
                message: "Batch call not found or access denied"
            });
        }

        const sanitizedBatchCall = {
            ...batchCall,
            phoneNumbers: [],
            processedPhoneNumbers: [],
            documents: []
        };

        return res.status(200).json({
            success: true,
            data: sanitizedBatchCall
        });
    } catch (error) {
        console.error('Error fetching batch call:', error);
        return res.status(error.statusCode || 500).json({
            success: false,
            message: error.message || "Failed to fetch batch call"
        });
    }
};

const getActiveBatchSessions = async (req, res) => {
    try {

        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 10));
        const skip = (page - 1) * limit;

        const query = {
            owner: req.user._id,
            status: { $in: ["processing", "running", "in_progress", "paused"] }
        };

        const sort = { createdAt: -1 };

        const [data, totalCount] = await Promise.all([
            BatchCall.find(query)
                .select('-phoneNumbers -processedPhoneNumbers -documents')
                .sort(sort)
                .skip(skip)
                .limit(limit)
                .populate('campaignId', 'campaignName')
                .populate('agentId', 'flow_id')
                .lean(),
            BatchCall.countDocuments(query)
        ]);

        const enhanced = data.map(batch => {
            const defaultTotal = typeof batch.totalContacts === 'number' ? batch.totalContacts : 0;

            let total = defaultTotal;
            let completed = 0;
 
            if (Array.isArray(batch.processedPhoneNumbers)) {
                
                total = defaultTotal || batch.processedPhoneNumbers.length || 0;
 
                completed = batch.processedPhoneNumbers.filter(p => p && p.status === 'completed').length;
            } else {
                
                if (typeof batch.contactsCompleted === 'number') {
                    completed = batch.contactsCompleted;
                } else if (typeof batch.contactsProcessed === 'number') {
                 
                    completed = batch.contactsProcessed;
                }
            }

            if (total > 0 && completed > total) completed = total;

            const progressPercent = total > 0 ? Number(((completed / total) * 100).toFixed(2)) : 0;

            return {
                ...batch,
                processedPhoneNumbers: [],
                phoneNumbers: [],
                documents: [],
                progressPercent
            };
        });

        return res.status(200).json({
            success: true,
            data: enhanced,
            pagination: {
                currentPage: page,
                totalPages: Math.ceil(totalCount / limit),
                totalCount,
                limit,
                hasNextPage: page < Math.ceil(totalCount / limit),
                hasPrevPage: page > 1
            }
        });
    } catch (error) {
        console.error('Error fetching active batch calls:', error);
        return res.status(error.statusCode || 500).json({
            success: false,
            message: error.message || "Failed to fetch active batch calls"
        });
    }
};

const getFailedAndCancelledBatchSessions = async (req, res) => {
    try {
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 10));
        const skip = (page - 1) * limit;

        const query = {
            owner: req.user._id,
            status: { $in: ["failed", "cancelled"] }
        };
        const sort = { createdAt: -1 };

        const [data, totalCount] = await Promise.all([
            BatchCall.find(query)
                .select('-phoneNumbers -processedPhoneNumbers -documents')
                .sort(sort)
                .skip(skip)
                .limit(limit)
                .populate('campaignId', 'campaignName')
                .populate('agentId', 'flow_id')
                .lean(),
            BatchCall.countDocuments(query)
        ]);

        const sanitizedData = data.map(batch => ({
            ...batch,
            phoneNumbers: [],
            processedPhoneNumbers: [],
            documents: []
        }));

        return res.status(200).json({
            success: true,
            data: sanitizedData,
            pagination: {
                currentPage: page,
                totalPages: Math.ceil(totalCount / limit),
                totalCount,
                limit,
                hasNextPage: page < Math.ceil(totalCount / limit),
                hasPrevPage: page > 1
            }
        });
    } catch (error) {
        console.error('Error fetching failed and cancelled batch calls:', error);
        return res.status(error.statusCode || 500).json({
            success: false,
            message: error.message || "Failed to fetch failed and cancelled batch calls"
        });
    }
};
const getCompletedBatchSessions = async (req, res) => {
    try {

        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 10));
        const skip = (page - 1) * limit;

        const query = {
            owner: req.user._id,
            status: "completed"
        };
        const sort = { createdAt: -1 };

        const [data, totalCount] = await Promise.all([
            BatchCall.find(query)
                .select('-phoneNumbers -processedPhoneNumbers -documents')
                .sort(sort)
                .skip(skip)
                .limit(limit)
                .populate('campaignId', 'campaignName')
                .populate('agentId', 'flow_id')
                .lean(),
            BatchCall.countDocuments(query)
        ]);

        const sanitizedData = data.map(batch => ({
            ...batch,
            phoneNumbers: [],
            processedPhoneNumbers: [],
            documents: []
        }));

        return res.status(200).json({
            success: true,
            data: sanitizedData,
            pagination: {
                currentPage: page,
                totalPages: Math.ceil(totalCount / limit),
                totalCount,
                limit,
                hasNextPage: page < Math.ceil(totalCount / limit),
                hasPrevPage: page > 1
            }
        });
    } catch (error) {
        console.error('Error fetching completed batch calls:', error);
        return res.status(error.statusCode || 500).json({
            success: false,
            message: error.message || "Failed to fetch completed batch calls"
        });
    }
};

const getScheduledBatchCalls = async (req, res) => {
    try {
 

        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 10));
        const skip = (page - 1) * limit;
 
        const query = { 
            owner: req.user._id,
            status: "scheduled",
            scheduledDateTime: { $ne: null }
        };
        const sort = { scheduledDateTime: -1 };  

        const [data, totalCount] = await Promise.all([
            BatchCall.find(query)
                .select('-phoneNumbers -processedPhoneNumbers -documents')
                .sort(sort)
                .skip(skip)
                .limit(limit)
                .populate('campaignId', 'campaignName')
                .populate('agentId', 'flow_id')
                .lean(),
            BatchCall.countDocuments(query)
        ]);

         
        const validScheduledCalls = data.filter(call => {
            return call.scheduledDateTime && 
                   call.scheduledDateTime instanceof Date && 
                   !isNaN(call.scheduledDateTime.getTime());
        });

        const sanitizedData = validScheduledCalls.map(batch => ({
            ...batch,
            phoneNumbers: [],
            processedPhoneNumbers: [],
            documents: []
        }));

        return res.status(200).json({
            success: true,
            data: sanitizedData,
            pagination: {
                currentPage: page,
                totalPages: Math.ceil(totalCount / limit),
                totalCount,
                limit,
                hasNextPage: page < Math.ceil(totalCount / limit),
                hasPrevPage: page > 1
            }
        });
    } catch (error) {
        console.error('Error fetching scheduled batch calls:', error);
        return res.status(error.statusCode || 500).json({
            success: false,
            message: error.message || "Failed to fetch scheduled batch calls"
        });
    }
};

const cancelScheduledBatchCall = async (req, res) => {
    try {
        const { batchCallId } = req.params;

 
        const batchCall = await BatchCall.findOne({
            _id: batchCallId,
            owner: req.user._id
        }).select('-phoneNumbers -processedPhoneNumbers -documents');

        if (!batchCall) {
            return res.status(404).json({
                success: false,
                message: "Batch call not found or access denied"
            });
        }
 
        if (batchCall.status !== 'scheduled') {
            return res.status(400).json({
                success: false,
                message: `Cannot cancel batch call with status '${batchCall.status}'. Only 'scheduled' batch calls can be cancelled.`
            });
        }

         
        try {
            const [delayed, waiting] = await Promise.all([
                batchCallQueue.getDelayed(),
                batchCallQueue.getWaiting()
            ]);

            const allJobs = [...delayed, ...waiting];
            const jobToCancel = allJobs.find(job =>
                job && job.data && job.data.batchCallId === batchCallId
            );

            if (jobToCancel) {
                await jobToCancel.remove();
                console.log(`Removed job ${jobToCancel.id} from queue`);
            } else {
                console.warn(`No queue job found for batch call ${batchCallId}`);
            }
        } catch (queueError) {
            console.error('Error removing job from queue:', queueError);
        }

        batchCall.status = 'cancelled';
        batchCall.completedAt = new Date();
        batchCall.errorMessage = 'Cancelled by user';
        await batchCall.save();

        const contactUpdateResult = await Contact.updateMany(
            { batchCallId: batchCallId, status: 'pending' },
            {
                $set: {
                    status: 'cancelled',
                    processedAt: new Date()
                }
            }
        );

        console.log(`Cancelled ${contactUpdateResult.modifiedCount} pending contacts`);

        return res.status(200).json({
            success: true,
            message: "Batch call cancelled successfully",
            data: {
                batchCallId: batchCall._id,
                batchName: batchCall.batchName,
                scheduledDateTime: batchCall.scheduledDateTime,
                cancelledAt: batchCall.completedAt,
                contactsCancelled: contactUpdateResult.modifiedCount
            }
        });
    } catch (error) {
        console.error('Error cancelling batch call:', error);
        return res.status(error.statusCode || 500).json({
            success: false,
            message: error.message || "Failed to cancel batch call"
        });
    }
};

const editScheduledBatchCall = async (req, res) => {
    try {
        const { batchCallId } = req.params;
        const { scheduledDateTime, batchName } = req.body;

        const batchCall = await BatchCall.findOne({
            _id: batchCallId,
            owner: req.user._id
        }).select('-phoneNumbers -processedPhoneNumbers -documents');

        if (!batchCall) {
            return res.status(404).json({
                success: false,
                message: "Batch call not found or access denied"
            });
        }

        if (batchCall.status !== 'scheduled') {
            return res.status(400).json({
                success: false,
                message: `Cannot edit batch call with status '${batchCall.status}'. Only 'scheduled' batch calls can be edited.`
            });
        }

        const updates = {};
        let jobNeedsRescheduling = false;

        if (batchName && batchName !== batchCall.batchName) {
            updates.batchName = batchName;
            batchCall.batchName = batchName;
        }

        let parsedScheduledDateTime = null;
        if (scheduledDateTime) {
            parsedScheduledDateTime = parseScheduledDateTime(scheduledDateTime);

            if (!parsedScheduledDateTime) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid scheduledDateTime. Must be a future date at least 30 seconds from now."
                });
            }

            const currentScheduled = batchCall.scheduledDateTime;
            const newScheduled = parsedScheduledDateTime;

            if (!currentScheduled || currentScheduled.getTime() !== newScheduled.getTime()) {
                updates.scheduledDateTime = parsedScheduledDateTime;
                batchCall.scheduledDateTime = parsedScheduledDateTime;
                jobNeedsRescheduling = true;
            }
        }

        if (Object.keys(updates).length === 0) {
            return res.status(400).json({
                success: false,
                message: "No valid updates provided"
            });
        }

        let oldJob = null;
        let newJob = null;

        if (jobNeedsRescheduling) {
            try {
                const [delayed, waiting] = await Promise.all([
                    batchCallQueue.getDelayed(),
                    batchCallQueue.getWaiting()
                ]);

                const allJobs = [...delayed, ...waiting];
                oldJob = allJobs.find(job =>
                    job && job.data && job.data.batchCallId === batchCallId
                );

                if (oldJob) {
                    const oldJobData = oldJob.data;
                    await oldJob.remove();
                    console.log(`Removed old job ${oldJob.id} from queue`);

                    const scheduledTime = parsedScheduledDateTime.getTime();
                    const currentTime = Date.now();
                    const delay = Math.max(0, scheduledTime - currentTime);

                    const jobConfig = {
                        attempts: 1,
                        backoff: {
                            type: 'exponential',
                            delay: 2000
                        },
                        delay: delay
                    };

                    const jobData = {
                        ...oldJobData,
                        scheduledDateTime: parsedScheduledDateTime.toISOString(),
                        batchName: batchCall.batchName
                    };

                    newJob = await batchCallQueue.add('processBatchCall', jobData, jobConfig);
                    console.log(`Created new job ${newJob.id} with updated schedule`);
                } else {
                    console.warn(`No queue job found for batch call ${batchCallId} - creating new one`);

                    const scheduledTime = parsedScheduledDateTime.getTime();
                    const currentTime = Date.now();
                    const delay = Math.max(0, scheduledTime - currentTime);

                    const userEmail = req.user.email;
                    const sip_trunk_id = await SipTrunk.getSipTrunkIdByEmail(userEmail);

                    const jobData = {
                        sip_trunk_id,
                        agentId: batchCall.agentId.toString(),
                        campaignId: batchCall.campaignId.toString(),
                        batchName: batchCall.batchName,
                        batchCallId: batchCall._id.toString(),
                        userId: req.user._id.toString(),
                        scheduledDateTime: parsedScheduledDateTime.toISOString(),
                        totalContacts: batchCall.totalContacts,
                        createdAt: new Date().toISOString()
                    };

                    const jobConfig = {
                        attempts: 1,
                        backoff: { type: 'exponential', delay: 2000 },
                        delay: delay
                    };

                    newJob = await batchCallQueue.add('processBatchCall', jobData, jobConfig);
                    console.log(`Created recovery job ${newJob.id}`);
                }
            } catch (queueError) {
                console.error('Error rescheduling job in queue:', queueError);
                return res.status(500).json({
                    success: false,
                    message: "Failed to reschedule batch call in queue",
                    error: queueError.message
                });
            }

            await Contact.updateMany(
                { batchCallId: batchCallId, status: 'pending' },
                { $set: { scheduledDateTime: parsedScheduledDateTime } }
            );
        }

        await batchCall.save();

        return res.status(200).json({
            success: true,
            message: "Batch call updated successfully",
            data: {
                batchCallId: batchCall._id,
                updates: updates,
                batchName: batchCall.batchName,
                scheduledDateTime: batchCall.scheduledDateTime,
                rescheduled: jobNeedsRescheduling,
                newJobId: newJob ? newJob.id : null,
                oldJobId: oldJob ? oldJob.id : null
            }
        });
    } catch (error) {
        console.error('Error editing batch call:', error);
        return res.status(error.statusCode || 500).json({
            success: false,
            message: error.message || "Failed to edit batch call"
        });
    }
};

const getBatchSummary = async (req, res) => {
    try {
        const { batchCallId } = req.params;

        const ownedBatch = await findOwnedBatch(batchCallId, req, res);
        if (!ownedBatch) return;

        // Call logs stamp batch_call_id as a string, but tolerate ObjectId
        // or missing stamps so old/edge rows still count.
        const orConds = [{ batch_call_id: String(batchCallId) }];
        if (mongoose.Types.ObjectId.isValid(batchCallId)) {
            orConds.push({ batch_call_id: new mongoose.Types.ObjectId(batchCallId) });
        }
        const match = { $or: orConds };

        const agg = await CallLog.aggregate([
            { $match: match },
            {
                $facet: {
                    totals: [ { $group: { _id: null, totalCalls: { $sum: 1 } } } ],
                    completed: [
                        { $match: { $or: [ { call_status: 'completed' }, { answered: true } ] } },
                        { $group: { _id: null, count: { $sum: 1 } } }
                    ],
                    failed: [
                        { $match: { call_status: 'failed' } },
                        { $group: { _id: null, count: { $sum: 1 } } }
                    ],
                    missed: [
                        { $match: { call_status: 'missed' } },  
                        { $group: { _id: null, count: { $sum: 1 } } }
                    ],
                    avgDuration: [
                        { $match: { $or: [ { answered: true }, { call_status: 'connected' }, { call_status: 'completed' } ], call_duration_seconds: { $exists: true, $gt: 0 } } },
                        { $group: { _id: null, avgDuration: { $avg: '$call_duration_seconds' } } }
                    ],
                    avgAudit: [
                        // overall_score is 1-5; ignore nulls and the 0
                        // placeholder written for empty transcripts.
                        { $match: { 'audit.overall_score': { $gt: 0 } } },
                        { $group: { _id: null, avgAudit: { $avg: '$audit.overall_score' } } }
                    ]
                }
            }
        ]);

        const resObj = (agg && agg[0]) || {};

        const totalCalls = (resObj.totals && resObj.totals[0] && resObj.totals[0].totalCalls) || 0;
        const completedCalls = (resObj.completed && resObj.completed[0] && resObj.completed[0].count) || 0;
        const failedCalls = (resObj.failed && resObj.failed[0] && resObj.failed[0].count) || 0;
        const avgDurationRaw = (resObj.avgDuration && resObj.avgDuration[0] && resObj.avgDuration[0].avgDuration) || 0;
        const avgAuditRaw = (resObj.avgAudit && resObj.avgAudit[0] && resObj.avgAudit[0].avgAudit) || null;
        const missedCalls=(resObj.missed && resObj.missed[0] && resObj.missed[0].count)
        const successRate = totalCalls > 0 ? Number(((completedCalls / totalCalls) * 100).toFixed(1)) : 0;
        const avgDuration = avgDurationRaw ? Math.round(avgDurationRaw) : 0;
        const avgAuditScore = avgAuditRaw !== null ? Number(avgAuditRaw.toFixed(2)) : null;

        return res.status(200).json({
            success: true,
            data: {
                batchCallId,
                batchName: ownedBatch?.batchName || null,
                campaignName: ownedBatch?.campaignName || null,
                totalCalls,
                answeredCalls:completedCalls,
                missedCalls,
                failedCalls,
                successRate,
                averageCallDurationSeconds: avgDuration,
                averageAuditScore: avgAuditScore,
                auditScale: 5
            }
        });
    } catch (error) {
        console.error('Error fetching batch summary:', error);
        return res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Failed to fetch batch summary' });
    }
};

// Single source of truth for the "12 outside vs 3 inside" gap: ingested
// contacts (BatchCall + Contact statuses) vs dialed call_logs, owner-scoped.
const getBatchCounts = async (req, res) => {
    try {
        const { batchCallId } = req.params;
        const ownedBatch = await findOwnedBatch(batchCallId, req, res);
        if (!ownedBatch) return;

        const batchOid = new mongoose.Types.ObjectId(batchCallId);
        const statusAgg = await Contact.aggregate([
            { $match: { batchCallId: batchOid } },
            { $group: { _id: '$status', count: { $sum: 1 } } }
        ]);
        const byStatus = { pending: 0, processing: 0, completed: 0, failed: 0, cancelled: 0 };
        for (const s of statusAgg) {
            if (byStatus[s._id] !== undefined) byStatus[s._id] = s.count;
        }
        const orConds = [{ batch_call_id: String(batchCallId) }, { batch_call_id: batchCallId }];
        if (mongoose.Types.ObjectId.isValid(batchCallId)) {
            orConds.push({ batch_call_id: new mongoose.Types.ObjectId(batchCallId) });
        }
        const callLogs = await CallLog.countDocuments({ $or: orConds });

        return res.status(200).json({
            success: true,
            data: {
                batchCallId,
                totalIngested: ownedBatch.totalContacts ?? 0,
                callLogs,
                contactsByStatus: byStatus,
                notDialed: byStatus.pending + byStatus.cancelled,
            }
        });
    } catch (error) {
        console.error('Error fetching batch counts:', error);
        return res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Failed to fetch batch counts' });
    }
};

// Direct per-batch call logs. Replaces the FE campaign-name + limit=500 +
// client-side batch_call_id filter roundtrip that dropped rows on reruns.
const getBatchCalls = async (req, res) => {
    try {
        const { batchCallId } = req.params;
        if (!await findOwnedBatch(batchCallId, req, res)) return;
        const limit = Math.min(1000, Math.max(1, parseInt(req.query.limit) || 500));

        const orConds = [{ batch_call_id: String(batchCallId) }, { batch_call_id: batchCallId }];
        if (mongoose.Types.ObjectId.isValid(batchCallId)) {
            orConds.push({ batch_call_id: new mongoose.Types.ObjectId(batchCallId) });
        }
        // Owner scoping: call_logs carry owner as ObjectId or string.
        const ownerOr = [{ owner: req.user._id }];
        try {
            ownerOr.push({ owner: String(req.user._id) });
        } catch { /* ignore */ }
        const data = await CallLog.find({ $or: orConds, $and: [{ $or: ownerOr }] })
            .sort({ created_at: -1 })
            .limit(limit)
            .lean();
        return res.status(200).json({ success: true, data });
    } catch (error) {
        console.error('Error fetching batch calls:', error);
        return res.status(error.statusCode || 500).json({ success: false, message: error.message || 'Failed to fetch batch calls' });
    }
};

const retryFailedBatch = async (req, res) => {
    try {
        const { batchCallId } = req.params;

        if (!batchCallId) {
            return res.status(400).json({ success: false, message: 'batchCallId is required' });
        }

        const batchCall = await BatchCall.findOne({ _id: batchCallId, owner: req.user._id }).select('-phoneNumbers -processedPhoneNumbers -documents').lean();
        if (!batchCall) {
            return res.status(404).json({ success: false, message: 'Batch call not found or access denied' });
        }

        try {
            await assertSufficientCredits(req.user._id);
        } catch (e) {
            return res.status(402).json({ success: false, message: 'Insufficient credits. Top up to retry failed calls.' });
        }

        const pythonServiceUrl = agentServiceUrl();
        const url = `${pythonServiceUrl}/telephony/batch/retry/${(batchCallId)}`;

       
        const response = await axios.post(url, null, {
            headers: { 'Content-Type': 'application/json' },
            timeout: 60000
        });
        console.log({response})

        return res.status(200).json({
            success: true,
            message: 'Retry triggered successfully',
            data: response.data
        });
    } catch (error) {
        console.error('Error retrying batch call:', error.response?.data || error.message || error);
        return res.status(error.response?.status || 500).json({
            success: false,
            message: error.response?.data?.message || error.message || 'Failed to trigger retry'
        });
    }
};

export default {
    createBatchCall,
    getQueueStatus,
    getContactsByBatch,
    forceProcessJobs,
    nuclearCleanQueue,
    pauseBatchCall,
    resumeBatchCall,
    stopBatchCall,
    getAllBatchSessions,
    getBatchSessionById,
    getActiveBatchSessions,
    getFailedAndCancelledBatchSessions,
    getCompletedBatchSessions,
    getScheduledBatchCalls,
    cancelScheduledBatchCall,
    editScheduledBatchCall,
    getBatchSummary,
    getBatchCounts,
    getBatchCalls,
    retryFailedBatch
};
