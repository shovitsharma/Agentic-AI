import path from "path";
import fs from "fs";
import axios from "axios";
import CallLog from "../models/CallLogs.js";
import Flow from "../models/Flow.js";
import { agentServiceUrl } from "../config/agentService.js";
import { 
  checkAssistantAccess, 
  checkInboundRecordingAccess, 
  generateRecordingPath, 
  generateRecordingUrl as buildRecordingUrl,
  generateRecordingDirectoryPath
} from "../utils/recordingUtils.js";
import { getBaseUrl } from "../utils/urlUtils.js";

export async function streamRecording(req, res, recordingPath, filename) {
  // Containment: generated paths must stay under the recordings root even if
  // route params carry `..` segments.
  const resolved = path.resolve(recordingPath);
  if (!resolved.startsWith("/home/local/recordings/")) {
    const err = new Error("Invalid recording path");
    err.statusCode = 400;
    throw err;
  }
  await fs.promises.access(resolved, fs.constants.F_OK);
  const stat = await fs.promises.stat(resolved);
  const ext = path.extname(filename || recordingPath).toLowerCase();

  const contentTypes = {
    '.wav': 'audio/wav',
    '.mp3': 'audio/mpeg',
    '.m4a': 'audio/mp4',
    '.ogg': 'audio/ogg'
  };
  const contentType = contentTypes[ext] || 'application/octet-stream';

  res.set('Content-Type', contentType);
  res.set('Content-Length', stat.size);
  res.set('Content-Disposition', `inline; filename="${path.basename(resolved)}"`);
  res.set('Cache-Control', 'private, no-store');

  const range = req.headers.range;
  if (range) {
    const parts = range.replace(/bytes=/, "").split("-");
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : stat.size - 1;
    const chunksize = (end - start) + 1;
    const file = fs.createReadStream(resolved, { start, end });
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunksize,
      'Content-Type': contentType,
    });
    file.pipe(res);
  } else {
    fs.createReadStream(resolved).pipe(res);
  }
}

export const getRecording = async (req, res) => {
  try {
    const { url } = req.query;
    const userId = req.user._id.toString();

    if (!url) {
      return res.status(400).json({ success: false, error: 'url parameter is required' });
    }

    const outboundRegex = /^\/home\/local\/recordings\/\d{4}-\d{2}-\d{2}\/[^\/]+\/([a-f0-9]{24})\/[^\/]+\/[^\/]+$/;
    const inboundRegex = /^\/home\/local\/recordings\/Inbound\/\d{4}-\d{2}-\d{2}\/[^\/]+\/[^\/]+$/;

    const outboundMatch = url.match(outboundRegex);
    const inboundMatch = url.match(inboundRegex);

    if (!outboundMatch && !inboundMatch) {
      return res.status(400).json({ success: false, error: 'Invalid recording path format' });
    }

    let hasAccess = false;
    if (outboundMatch) {
      hasAccess = await checkAssistantAccess(outboundMatch[1], userId);
    } else if (inboundMatch) {
      const calledFrom = url.split('/').slice(-2, -1)[0];
      hasAccess = await checkInboundRecordingAccess(calledFrom, userId);
    }

    if (!hasAccess) {
      return res.status(403).json({ success: false, error: 'Access denied' });
    }

    try {
      await streamRecording(req, res, url, url);
    } catch (fileError) {
      res.status(404).json({ success: false, error: 'Recording not found', details: url });
    }
  } catch (error) {
    console.error('[Recording] fetch error:', error.message);
    res.status(500).json({ success: false, error: 'Failed to fetch recording' });
  }
};

export const getRecordingByParams = async (req, res) => {
  try {
    const { campaign_name, agent_id, called_from, filename } = req.params;
    const { date } = req.query;
    const userId = req.user._id.toString();

    if (!campaign_name || !agent_id || !called_from || !filename) {
      return res.status(400).json({ success: false, error: 'campaign_name, agent_id, called_from, filename required' });
    }

    const hasAccess = await checkAssistantAccess(agent_id, userId);
    if (!hasAccess) {
      return res.status(403).json({ success: false, error: 'Access denied' });
    }

    const recordingDate = date || new Date().toISOString().split('T')[0];
    const recordingPath = generateRecordingPath("outbound", recordingDate, campaign_name, agent_id, called_from, filename);

    try {
      await streamRecording(req, res, recordingPath, filename);
    } catch (fileError) {
      return res.status(404).json({
        success: false, error: 'Recording not found', path: recordingPath,
        params: { campaign_name, agent_id, called_from, filename, date: recordingDate }
      });
    }
  } catch (error) {
    console.error('[Recording] params fetch error:', error.message);
    res.status(500).json({ success: false, error: 'Failed to fetch recording' });
  }
};

export const getInboundRecordingByParams = async (req, res) => {
  try {
    const { called_from, filename } = req.params;
    const { date } = req.query;
    const userId = req.user._id.toString();

    if (!called_from || !filename) {
      return res.status(400).json({ success: false, error: 'called_from, filename required' });
    }

    const hasAccess = await checkInboundRecordingAccess(called_from, userId);
    if (!hasAccess) {
      return res.status(403).json({ success: false, error: 'Access denied' });
    }

    const recordingDate = date || new Date().toISOString().split('T')[0];
    const recordingPath = generateRecordingPath("inbound", recordingDate, null, null, called_from, filename);

    try {
      await streamRecording(req, res, recordingPath, filename);
    } catch (fileError) {
      return res.status(404).json({
        success: false, error: 'Recording not found', path: recordingPath,
        params: { called_from, filename, date: recordingDate }
      });
    }
  } catch (error) {
    console.error('[Recording] inbound fetch error:', error.message);
    res.status(500).json({ success: false, error: 'Failed to fetch inbound recording' });
  }
};

export const generateRecordingUrl = async (req, res) => {
  try {
    const { campaign_name, agent_id, called_from, filename, date } = req.body;
    const userId = req.user._id.toString();

    if (!campaign_name || !agent_id || !called_from || !filename) {
      return res.status(400).json({ success: false, error: 'campaign_name, agent_id, called_from, filename required' });
    }

    const hasAccess = await checkAssistantAccess(agent_id, userId);
    if (!hasAccess) {
      return res.status(403).json({ success: false, error: 'Access denied' });
    }

    const recordingDate = date || new Date().toISOString().split('T')[0];
    const recordingPath = generateRecordingPath("outbound", recordingDate, campaign_name, agent_id, called_from, filename);
    const baseUrl = getBaseUrl(req, true);
    const recordingUrl = buildRecordingUrl(baseUrl, "outbound", campaign_name, agent_id, called_from, filename, recordingDate);

    res.status(200).json({
      success: true,
      data: { recording_url: recordingUrl, recording_path: recordingPath, campaign_name, agent_id, called_from, filename, date: recordingDate }
    });
  } catch (error) {
    console.error('[Recording] URL gen error:', error.message);
    res.status(500).json({ success: false, error: 'Failed to generate recording URL' });
  }
};

export const generateInboundRecordingUrl = async (req, res) => {
  try {
    const { called_from, filename, date } = req.body;
    const userId = req.user._id.toString();

    if (!called_from || !filename) {
      return res.status(400).json({ success: false, error: 'called_from, filename required' });
    }

    const hasAccess = await checkInboundRecordingAccess(called_from, userId);
    if (!hasAccess) {
      return res.status(403).json({ success: false, error: 'Access denied' });
    }

    const recordingDate = date || new Date().toISOString().split('T')[0];
    const recordingPath = generateRecordingPath("inbound", recordingDate, null, null, called_from, filename);
    const baseUrl = getBaseUrl(req, true);
    const recordingUrl = buildRecordingUrl(baseUrl, "inbound", null, null, called_from, filename, recordingDate);

    res.status(200).json({
      success: true,
      data: { recording_url: recordingUrl, recording_path: recordingPath, called_from, filename, date: recordingDate, call_type: 'inbound' }
    });
  } catch (error) {
    console.error('[Recording] inbound URL gen error:', error.message);
    res.status(500).json({ success: false, error: 'Failed to generate inbound recording URL' });
  }
};

export const listRecordings = async (req, res) => {
  try {
    const { campaign_name, agent_id, called_from } = req.params;
    const { date } = req.query;
    const userId = req.user._id.toString();

    if (!campaign_name || !agent_id || !called_from) {
      return res.status(400).json({ success: false, error: 'campaign_name, agent_id, called_from required' });
    }

    const hasAccess = await checkAssistantAccess(agent_id, userId);
    if (!hasAccess) {
      return res.status(403).json({ success: false, error: 'Access denied' });
    }

    const recordingDate = date || new Date().toISOString().split('T')[0];
    const recordingDir = generateRecordingDirectoryPath("outbound", recordingDate, campaign_name, agent_id, called_from);

    try {
      const files = await fs.promises.readdir(recordingDir);
      const baseUrl = getBaseUrl(req, true);
      const recordings = files
        .filter(file => /\.(wav|mp3|m4a)$/i.test(file))
        .map(filename => ({
          filename,
          recording_url: buildRecordingUrl(baseUrl, "outbound", campaign_name, agent_id, called_from, filename, recordingDate),
          recording_path: `${recordingDir}/${filename}`,
          campaign_name, agent_id, called_from, date: recordingDate
        }));

      res.status(200).json({ success: true, data: { recordings, total: recordings.length, directory: recordingDir } });
    } catch (error) {
      return res.status(404).json({ success: false, error: 'Recording directory not found', path: recordingDir });
    }
  } catch (error) {
    console.error('[Recording] list error:', error.message);
    res.status(500).json({ success: false, error: 'Failed to list recordings' });
  }
};

export const listInboundRecordings = async (req, res) => {
  try {
    const { called_from } = req.params;
    const { date } = req.query;
    const userId = req.user._id.toString();

    if (!called_from) {
      return res.status(400).json({ success: false, error: 'called_from required' });
    }

    const hasAccess = await checkInboundRecordingAccess(called_from, userId);
    if (!hasAccess) {
      return res.status(403).json({ success: false, error: 'Access denied' });
    }

    const recordingDate = date || new Date().toISOString().split('T')[0];
    const recordingDir = generateRecordingDirectoryPath("inbound", recordingDate, null, null, called_from);

    try {
      const files = await fs.promises.readdir(recordingDir);
      const baseUrl = getBaseUrl(req, true);
      const recordings = files
        .filter(file => /\.(wav|mp3|m4a)$/i.test(file))
        .map(filename => ({
          filename,
          recording_url: buildRecordingUrl(baseUrl, "inbound", null, null, called_from, filename, recordingDate),
          recording_path: `${recordingDir}/${filename}`,
          called_from, filename, date: recordingDate, call_type: 'inbound'
        }));

      res.status(200).json({ success: true, data: { recordings, total: recordings.length, directory: recordingDir, call_type: 'inbound' } });
    } catch (error) {
      return res.status(404).json({ success: false, error: 'Recording directory not found', path: recordingDir });
    }
  } catch (error) {
    console.error('[Recording] inbound list error:', error.message);
    res.status(500).json({ success: false, error: 'Failed to list inbound recordings' });
  }
};

export const checkRecordingExists = async (req, res) => {
  try {
    const { campaign_name, agent_id, called_from, filename } = req.params;
    const { date } = req.query;
    const userId = req.user._id.toString();

    if (!campaign_name || !agent_id || !called_from || !filename) {
      return res.status(400).json({ success: false, error: 'campaign_name, agent_id, called_from, filename required' });
    }

    const hasAccess = await checkAssistantAccess(agent_id, userId);
    if (!hasAccess) {
      return res.status(403).json({ success: false, error: 'Access denied' });
    }

    const recordingDate = date || new Date().toISOString().split('T')[0];
    const recordingPath = generateRecordingPath("outbound", recordingDate, campaign_name, agent_id, called_from, filename);

    try {
      const stat = await fs.promises.stat(recordingPath);
      const baseUrl = getBaseUrl(req, true);
      res.status(200).json({
        success: true,
        data: {
          exists: true,
          recording_url: buildRecordingUrl(baseUrl, "outbound", campaign_name, agent_id, called_from, filename, recordingDate),
          recording_path: recordingPath, file_size: stat.size, created: stat.birthtime, modified: stat.mtime,
          campaign_name, agent_id, called_from, filename, date: recordingDate
        }
      });
    } catch (error) {
      res.status(200).json({
        success: true,
        data: { exists: false, recording_path: recordingPath, campaign_name, agent_id, called_from, filename, date: recordingDate }
      });
    }
  } catch (error) {
    console.error('[Recording] check error:', error.message);
    res.status(500).json({ success: false, error: 'Failed to check recording' });
  }
};

export const checkInboundRecordingExists = async (req, res) => {
  try {
    const { called_from, filename } = req.params;
    const { date } = req.query;
    const userId = req.user._id.toString();

    if (!called_from || !filename) {
      return res.status(400).json({ success: false, error: 'called_from, filename required' });
    }

    const hasAccess = await checkInboundRecordingAccess(called_from, userId);
    if (!hasAccess) {
      return res.status(403).json({ success: false, error: 'Access denied' });
    }

    const recordingDate = date || new Date().toISOString().split('T')[0];
    const recordingPath = generateRecordingPath("inbound", recordingDate, null, null, called_from, filename);

    try {
      const stat = await fs.promises.stat(recordingPath);
      const baseUrl = getBaseUrl(req, true);
      res.status(200).json({
        success: true,
        data: {
          exists: true,
          recording_url: buildRecordingUrl(baseUrl, "inbound", null, null, called_from, filename, recordingDate),
          recording_path: recordingPath, file_size: stat.size, created: stat.birthtime, modified: stat.mtime,
          called_from, filename, date: recordingDate, call_type: 'inbound'
        }
      });
    } catch (error) {
      res.status(200).json({
        success: true,
        data: { exists: false, recording_path: recordingPath, called_from, filename, date: recordingDate, call_type: 'inbound' }
      });
    }
  } catch (error) {
    console.error('[Recording] inbound check error:', error.message);
    res.status(500).json({ success: false, error: 'Failed to check inbound recording' });
  }
};

// Stream a call recording from GCS via the python service (which holds the
// credentials). Owner-scoped: the room must belong to one of the user's logs
// carrying a recording_gcs_path.
export const streamGcsRecording = async (req, res) => {
  try {
    const userId = req.user._id.toString();
    const room = String(req.params.room || "").replace(/[^A-Za-z0-9_-]/g, "");
    if (!room) {
      return res.status(400).json({ success: false, error: "Invalid room" });
    }
    const log = await CallLog.findOne({
      room_name: room,
      $or: [{ owner: userId }, { owner: req.user._id }],
      recording_gcs_path: { $exists: true, $ne: null, $ne: "" },
    }).select("_id").lean();
    if (!log) {
      return res.status(404).json({ success: false, error: "Recording not found" });
    }
    const svcUrl = agentServiceUrl();
    const upstream = await axios.get(
      `${svcUrl}/v1/recordings/by-room/${room}`,
      { responseType: "stream", timeout: 30000, validateStatus: () => true }
    );
    if (upstream.status !== 200 || !upstream.data) {
      console.error(`[Recording] GCS blob missing for room ${room} (path stamped but not in bucket — check egress upload/IAM)`);
      return res.status(404).json({ success: false, error: "Recording not found" });
    }
    res.set("Content-Type", "audio/mp4");
    if (upstream.headers['content-length']) res.set("Content-Length", upstream.headers['content-length']);
    res.set("Accept-Ranges", upstream.headers['accept-ranges'] || "none");
    res.set("Content-Disposition", `inline; filename="${room}.mp4"`);
    res.set("Cache-Control", "public, max-age=3600");
    upstream.data.on("error", () => {
      try { res.end(); } catch { /* client gone */ }
    });
    upstream.data.pipe(res);
  } catch (error) {
    console.error("[Recording] gcs proxy error:", error.message);
    if (!res.headersSent) res.status(500).json({ success: false, error: "Failed to fetch recording" });
  }
};
