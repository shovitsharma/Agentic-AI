import Campaign from "../models/Campaign.js";
import User from "../models/User.js";
import { buildCampaignRetryPolicy } from "../utils/callRetry.js";
import { ErrorHandler } from "../errors/ErrorHandler.js";
import ErrorWrapper from "../errors/ErrorWrapper.js";
import BatchCall from "../models/BatchCall.js";
import Contact from "../models/Contact.js";
import { batchCallQueue } from "../config/queue.js";
import mongoose from "mongoose";
import { MissingParams } from "../utils/helper.js";
import { normalizeBulkCallingWindow } from "../utils/bulkCallingWindow.js";

export const createCampaign = ErrorWrapper(async (req, res) => {  
  const { campaignName, questions, agents, inputs, outcome_badges, call_transfer_number } = req.body;
  const owner = req.user._id;

  const missingParams = MissingParams(req.body, ['campaignName', 'questions', 'agents', 'inputs']);
  if(missingParams){
    throw new ErrorHandler(400, missingParams);
  }

  if(!Array.isArray(questions) || !Array.isArray(agents) || !Array.isArray(inputs)){
    throw new ErrorHandler(400, "Questions, agents and inputs must be an array.");
  }
  if (outcome_badges && !Array.isArray(outcome_badges)) {
    throw new ErrorHandler(400, "outcome_badges must be an array if provided.");
  }

  const existing = await Campaign.findOne({ campaignName, owner });
  if (existing) {
    throw new ErrorHandler(400, "Campaign with the same name already exists.");
  }

  questions.forEach((q, index) => {
    if (!q.fieldName || !q.question) {
      throw new ErrorHandler(400, `Each question must have a 'fieldName' and 'question'. Error at index ${index}.`);
    }
  });

  agents.forEach((agent, index) => {
    if (!agent.id || !agent.name) {
      throw new ErrorHandler(400, `Each agent must have an 'id' and 'name'. Error at index ${index}.`);
    }
    if (!mongoose.Types.ObjectId.isValid(agent.id)) {
      throw new ErrorHandler(400, `Agent at index ${index} has an invalid 'id'.`);
    }
  });

  if (outcome_badges) {
    outcome_badges.forEach((badge, index) => {
      if (!badge.label || !badge.prompt) {
        throw new ErrorHandler(400, `Each outcome_badge must have a 'label' and 'prompt'. Error at index ${index}.`);
      }
    });
  }


  const ownerSettings = await User.findById(owner).select('callRetry').lean();
  const newCampaign = new Campaign({
    campaignName,
    owner,
    questions,
    agents,
    inputs,
    ...(outcome_badges ? { outcome_badges } : {}),
    ...(call_transfer_number ? { call_transfer_number } : {}),
    // Snapshot the workspace retry policy at launch. The client cannot
    // override it, so every new run follows the owner's Settings.
    ...sanitizeScheduleFields({
      ...req.body,
      retry: buildCampaignRetryPolicy(ownerSettings?.callRetry),
    }, owner)
  });

  const savedCampaign = await newCampaign.save();

  res.status(201).json({
    success: true,
    message: "Campaign created successfully!",
    data: savedCampaign,
  });
});

export const getCampaigns = ErrorWrapper(async (req, res) => {
  const owner = req.user._id;
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.max(1, parseInt(req.query.limit, 10) || 10);
  const skip = (page - 1) * limit;

  const [campaigns, totalCampaigns] = await Promise.all([
    Campaign.find({ owner }).sort({ createdAt: -1 }).skip(skip).limit(limit).select('-__v').lean(),
    Campaign.countDocuments({ owner })
  ]);

  res.json({ success: true, data: { campaigns, totalPages: Math.ceil(totalCampaigns/limit), totalItems: totalCampaigns } });
});

export const getAllCampaigns = ErrorWrapper(async (req, res) => {
  const owner = req.user._id;
  const campaigns = await Campaign.find({ owner }).sort({ createdAt: -1 }).select('-__v').lean();
  res.json({ success: true, data: { campaigns, totalItems: campaigns.length } });
});

// Validates the compliance/scheduling block shared by create and
// update. Returns sanitized fields to persist (never trusts client timestamps).
const sanitizeScheduleFields = (body, owner) => {
  const out = {};
  const {
    callingWindow, callingDays, timezone, skipDnc, recencyDays, recurring, consent,
    dltSenderId, dltTemplateId, appointment_booking, retry,
  } = body;

  if (appointment_booking !== undefined) {
    const enabled = typeof appointment_booking === 'boolean' ? appointment_booking : appointment_booking?.enabled;
    if (typeof enabled !== 'boolean') throw new ErrorHandler(400, "appointment_booking.enabled must be a boolean.");
    out.appointment_booking = { enabled };
  }

  if (retry !== undefined) {
    if (typeof retry !== 'object' || retry === null || Array.isArray(retry)) {
      throw new ErrorHandler(400, "retry must be an object.");
    }
    const enabled = retry.enabled;
    if (typeof enabled !== 'boolean') {
      throw new ErrorHandler(400, "retry.enabled must be a boolean.");
    }
    const maxAttempts = retry.max_attempts ?? retry.maxRetries;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 0 || maxAttempts > 10) {
      throw new ErrorHandler(400, "retry.max_attempts must be an integer 0-10.");
    }
    const intervalMinutes = retry.retry_interval_minutes ?? retry.intervalMinutes;
    if (!Number.isInteger(intervalMinutes) || intervalMinutes < 1 || intervalMinutes > 1440) {
      throw new ErrorHandler(400, "retry.retry_interval_minutes must be an integer 1-1440.");
    }
    out.retry = { enabled, max_attempts: maxAttempts, retry_interval_minutes: intervalMinutes };
  }

  if (callingWindow !== undefined && (typeof callingWindow !== 'object' || callingWindow === null)) {
    throw new ErrorHandler(400, "callingWindow must be an object with start/end.");
  }
  try {
    out.callingWindow = normalizeBulkCallingWindow(callingWindow);
  } catch (error) {
    throw new ErrorHandler(400, error.message);
  }
  if (callingDays !== undefined) {
    if (!Array.isArray(callingDays) || callingDays.some(d => !Number.isInteger(d) || d < 0 || d > 6)) {
      throw new ErrorHandler(400, "callingDays must be an array of integers 0-6.");
    }
    out.callingDays = callingDays;
  }
  if (timezone !== undefined) {
    if (typeof timezone !== 'string' || timezone.length > 64) {
      throw new ErrorHandler(400, "Invalid timezone.");
    }
    out.timezone = timezone || 'Asia/Kolkata';
  }
  // Bulk campaigns must always honor the owner's do-not-call list. Keep the
  // legacy field for compatibility, but never allow a client to disable it.
  if (skipDnc !== undefined && typeof skipDnc !== 'boolean') {
    throw new ErrorHandler(400, "skipDnc must be a boolean.");
  }
  out.skipDnc = true;
  if (recencyDays !== undefined) {
    if (!Number.isInteger(recencyDays) || recencyDays < 0 || recencyDays > 365) {
      throw new ErrorHandler(400, "recencyDays must be an integer 0-365.");
    }
    out.recencyDays = recencyDays;
  }
  if (recurring !== undefined) {
    const mode = typeof recurring === 'string' ? recurring : recurring?.mode;
    if (!['one-time', 'daily', 'weekly'].includes(mode)) {
      throw new ErrorHandler(400, "recurring.mode must be one-time, daily or weekly.");
    }
    const maxRuns = recurring?.maxRuns;
    if (maxRuns !== undefined && (!Number.isInteger(maxRuns) || maxRuns < 1 || maxRuns > 100)) {
      throw new ErrorHandler(400, "recurring.maxRuns must be an integer 1-100.");
    }
    out.recurring = { mode, ...(maxRuns !== undefined ? { maxRuns } : {}) };
  }
  if (body.concurrencyLimit !== undefined) {
    if (!Number.isInteger(body.concurrencyLimit) || body.concurrencyLimit < 1 || body.concurrencyLimit > 20) {
      throw new ErrorHandler(400, "concurrencyLimit must be an integer 1-20.");
    }
    out.concurrencyLimit = body.concurrencyLimit;
  }
  if (consent !== undefined) {
    const confirmed = typeof consent === 'boolean' ? consent : consent?.confirmed;
    if (typeof confirmed !== 'boolean') throw new ErrorHandler(400, "consent.confirmed must be a boolean.");
    out.consent = confirmed
      ? { confirmed: true, confirmedAt: new Date(), confirmedBy: owner }
      : { confirmed: false, confirmedAt: null, confirmedBy: null };
  }
  if (dltSenderId !== undefined) {
    if (typeof dltSenderId !== 'string' || !/^[A-Za-z0-9-]{0,30}$/.test(dltSenderId)) {
      throw new ErrorHandler(400, "dltSenderId must be alphanumeric/dash, max 30 chars.");
    }
    out.dltSenderId = dltSenderId.trim();
  }
  if (dltTemplateId !== undefined) {
    if (typeof dltTemplateId !== 'string' || !/^[A-Za-z0-9-_]{0,60}$/.test(dltTemplateId)) {
      throw new ErrorHandler(400, "dltTemplateId must be alphanumeric/dash/underscore, max 60 chars.");
    }
    out.dltTemplateId = dltTemplateId.trim();
  }
  return out;
};

export const updateCampaign = ErrorWrapper(async (req, res) => {
  const { campaignId } = req.params;
  const owner = req.user._id;
  const { campaignName, questions, agents, inputs, outcome_badges, call_transfer_number } = req.body;

  const missingParams = MissingParams(req.body, ['campaignName', 'questions', 'agents', 'inputs']);

  if(missingParams){
    throw new ErrorHandler(400, missingParams);
  }

  if(!Array.isArray(questions) || !Array.isArray(agents) || !Array.isArray(inputs)){
    throw new ErrorHandler(400, "Questions, agents and inputs must be an array.");
  }
  if (outcome_badges && !Array.isArray(outcome_badges)) {
    throw new ErrorHandler(400, "outcome_badges must be an array if provided.");
  }

  // Identify the campaign by id and owner, never by name: looking it up by
  // name made renaming impossible, and the write below used to target
  // campaignId without ever checking it belonged to the caller.
  const existingCampaign = await Campaign.findOne({ _id: campaignId, owner });

  if(!existingCampaign){
    throw new ErrorHandler(404, "Campaign not found or you do not have permission to update it.");
  }

  // A rename must not collide with another campaign this owner already has.
  if (campaignName !== existingCampaign.campaignName) {
    const clash = await Campaign.findOne({ campaignName, owner, _id: { $ne: campaignId } });
    if (clash) {
      throw new ErrorHandler(400, "Campaign with the same name already exists.");
    }
  }

  if (outcome_badges) {
    outcome_badges.forEach((badge, index) => {
      if (!badge.label || !badge.prompt) {
        throw new ErrorHandler(400, `Each outcome_badge must have a 'label' and 'prompt'. Error at index ${index}.`);
      }
    });
  }

  const updateFields = {
    campaignName, questions, agents, inputs,
    ...sanitizeScheduleFields(req.body, owner)
  };
  if (outcome_badges) updateFields.outcome_badges = outcome_badges;
  if (call_transfer_number) updateFields.call_transfer_number = call_transfer_number;

  const updatedCampaign = await Campaign.findOneAndUpdate(
    { _id: campaignId, owner },
    updateFields,
    { new: true, runValidators: true }
  );

  res.status(200).json({
    success: true,
    message: "Campaign updated successfully!",
    data: updatedCampaign,
  });
});

export const deleteCampaign = ErrorWrapper(async (req, res) => {
  const { campaignId } = req.params;
  const owner = req.user._id;

  const deletedCampaign = await Campaign.findOneAndDelete({ _id: campaignId, owner });

  if (!deletedCampaign) {
    throw new ErrorHandler(404, "Campaign not found or you do not have permission to delete it.");
  }

  // Cascade: pull queued jobs, then remove runs and contacts owned by the caller.
  const batches = await BatchCall.find({ campaignId, owner }).select('_id');
  const batchIds = batches.map(b => b._id.toString());
  try {
    const [delayed, waiting] = await Promise.all([
      batchCallQueue.getDelayed(),
      batchCallQueue.getWaiting()
    ]);
    await Promise.all(
      [...delayed, ...waiting]
        .filter(job => job?.data && batchIds.includes(String(job.data.batchCallId)))
        .map(job => job.remove())
    );
  } catch (queueError) {
    console.error('Error removing queued jobs for deleted campaign:', queueError);
  }
  const [contactResult, batchResult] = await Promise.all([
    Contact.deleteMany({ campaignId: String(campaignId), owner }),
    BatchCall.deleteMany({ campaignId, owner })
  ]);

  res.status(200).json({
    success: true,
    message: "Campaign deleted successfully!",
    data: {
      batchesRemoved: batchResult.deletedCount,
      contactsRemoved: contactResult.deletedCount
    }
  });
});


export const getCampaignById = ErrorWrapper(async (req, res) => {
  const { campaignId } = req.params;
  const owner = req.user._id;

  if (!campaignId || !mongoose.Types.ObjectId.isValid(campaignId)) {
    throw new ErrorHandler(400, "Invalid or missing campaignId.");
  }

  const campaign = await Campaign.findOne({ _id: campaignId, owner }).select('-__v').lean();

  if (!campaign) {
    throw new ErrorHandler(404, "Campaign not found or you do not have permission to view it.");
  }

  res.status(200).json({
    success: true,
    message: "Campaign details fetched successfully!",
    data: campaign,
  });
});
