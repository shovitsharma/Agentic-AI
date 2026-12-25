import fs from "fs/promises";
import Flow from "../models/Flow.js";
import CallLog from "../models/CallLogs.js";
import mongoose from "mongoose";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc.js";
import timezone from "dayjs/plugin/timezone.js";

dayjs.extend(utc);
dayjs.extend(timezone);

const assistantAccessCache = new Map();
const CACHE_TTL = 5 * 60 * 1000;

export const checkAssistantAccess = async (agentId, userId) => {
  const cacheKey = `${userId}-${agentId}`;
  const cached = assistantAccessCache.get(cacheKey);

  if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
    return cached.hasAccess;
  }

  try {
    const assistant = await Flow.findOne({
      _id: new mongoose.Types.ObjectId(agentId),
      user_id: new mongoose.Types.ObjectId(userId)
    });

    const hasAccess = !!assistant;
    assistantAccessCache.set(cacheKey, { hasAccess, timestamp: Date.now() });
    return hasAccess;
  } catch (error) {
    return false;
  }
};

export const checkInboundRecordingAccess = async (calledFrom, userId) => {
  try {
    if (!calledFrom || !userId) return false;
    // Bind the inbound number to the user through their own call history:
    // only someone who actually received calls on this number may list or
    // stream its recordings.
    const ownerForms = [new mongoose.Types.ObjectId(userId), String(userId)];
    const hit = await CallLog.exists({
      $or: [{ called_from: String(calledFrom) }, { calledFrom: String(calledFrom) }],
      owner: { $in: ownerForms },
    });
    return !!hit;
  } catch (error) {
    return false;
  }
};

export const checkRecordingExists = async (recordingPath) => {
  try {
    await fs.access(recordingPath);
    return true;
  } catch {
    return false;
  }
};

export const generateRecordingDirectoryPath = (callType, date, campaignName, agentId, calledFrom) => {
  if (callType === 'outbound') {
    return `/home/local/recordings/${date}/${campaignName}/${agentId}/${calledFrom}`;
  }
  return `/home/local/recordings/Inbound/${date}/${calledFrom}`;
};

export const generateRecordingPath = (callType, date, campaignName, agentId, calledFrom, filename) => {
  if (callType === 'outbound') {
    return `/home/local/recordings/${date}/${campaignName}/${agentId}/${calledFrom}/${filename}`;
  }
  return `/home/local/recordings/Inbound/${date}/${calledFrom}/${filename}`;
};

export const generateRecordingUrl = (baseUrl, callType, campaignName, agentId, calledFrom, filename, date) => {
  if (callType === 'outbound') {
    return `${baseUrl}/api/recordings/file/${encodeURIComponent(campaignName)}/${encodeURIComponent(agentId)}/${encodeURIComponent(calledFrom)}/${encodeURIComponent(filename)}?date=${date}`;
  }
  return `${baseUrl}/api/recordings/inbound/${encodeURIComponent(calledFrom)}/${encodeURIComponent(filename)}?date=${date}`;
};

export const generateRecordingUrlFromCallLog = async (callLog, baseUrl, userId) => {
  try {
    // GCS recordings (the live path since egress uploads to the bucket):
    // serve via the node proxy, no local-disk check.
    if (callLog.recording_gcs_path && callLog.room_name) {
      return {
        recording_url: `${baseUrl}/api/recordings/gcs/${callLog.room_name}`,
        recording_path: callLog.recording_gcs_path,
        campaign_name: callLog.campaign_name,
        agent_id: callLog.agent_id,
        called_from: callLog.called_from,
        filename: callLog.recording_filename,
        date: callLog.created_at,
        call_type: callLog.call_type || 'outbound',
      };
    }
    const { campaign_name: campaignName, agent_id: agentId, called_from: calledFrom, recording_filename: filename } = callLog;
    const callType = callLog.call_type || 'outbound';

    if (callType === 'outbound') {
      if (!campaignName || !agentId || !calledFrom || !filename || !filename.trim()) return null;
      const hasAccess = await checkAssistantAccess(agentId, userId);
      if (!hasAccess) return null;
    } else {
      if (!calledFrom || !filename || !filename.trim()) return null;
      const hasInboundAccess = await checkInboundRecordingAccess(calledFrom, userId);
      if (!hasInboundAccess) return null;
    }

    const date = callLog.created_at
      ? dayjs(callLog.created_at).tz('Asia/Kolkata').format('YYYY-MM-DD')
      : dayjs().tz('Asia/Kolkata').format('YYYY-MM-DD');

    const recordingPath = generateRecordingPath(callType, date, campaignName, agentId, calledFrom, filename);
    const fileExists = await checkRecordingExists(recordingPath);
    if (!fileExists) return null;

    const recordingUrl = generateRecordingUrl(baseUrl, callType, campaignName, agentId, calledFrom, filename, date);

    return { recording_url: recordingUrl, recording_path: recordingPath, campaign_name: campaignName, agent_id: agentId, called_from: calledFrom, filename, date, call_type: callType };
  } catch (error) {
    return null;
  }
};
