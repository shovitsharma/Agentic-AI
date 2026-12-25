import CallLog from "../models/CallLogs.js";
import BatchCall from "../models/BatchCall.js";
import Flow from "../models/Flow.js";
import mongoose from "mongoose";
import ExcelJS from "exceljs";
import ErrorWrapper from "../errors/ErrorWrapper.js";
import CallLogsService from "../services/callLogsService.js";
import { generateRecordingUrlFromCallLog } from "../utils/recordingUtils.js";
import { getBaseUrl } from "../utils/urlUtils.js";

const processCallLogsWithRecordings = async (callLogs, baseUrl, userId) => {
  if (!Array.isArray(callLogs) || callLogs.length === 0) {
    return [];
  }

  const processedCallLogs = [];
  
  for (const callLog of callLogs) {
    const processedCallLog = { ...callLog };
    
    // Only add recording_info if recording_filename exists and user has access
    if (callLog.recording_filename && callLog.recording_filename.trim() !== '') {
      const recordingInfo = await generateRecordingUrlFromCallLog(callLog, baseUrl, userId);
      if (recordingInfo) {
        processedCallLog.recording_info = recordingInfo;
      }
    }
    
    processedCallLogs.push(processedCallLog);
  }
  
  return processedCallLogs;
};

export const getAllCallLogsCampaign = async (req, res) => {
  try {
    const userId = req.user._id.toString();
    const campaignName = req.params.campaignName;
    const limit = parseInt(req.query.limit) || 100;
    const page = parseInt(req.query.page) || 1;

    const callLogs = await CallLogsService.getCallLogsByCampaign(userId, campaignName, { limit, page });

    res.json({ success: true, data: callLogs });
  } catch (error) {
    console.error('Error fetching logs:', error);
    res.status(500).json({ success: false, message: 'Server Error' });
  }
};

export const exportAllCallLogsExcel = async (req, res) => {
  try {
    const userId = req.user._id.toString();
    const userIdString = String(userId);
    const campaignName = req.body?.campaignName;
    const date = req.body?.date; // Expecting 'YYYY-MM-DD' or ISO string

    const matchFilter = {
      owner: userIdString,
    };
    if (campaignName) matchFilter.campaign_name = campaignName;
    if (date) {
      // Filter logs for the specific date (using created_at)
      const start = new Date(date);
      const end = new Date(date);
      end.setHours(23, 59, 59, 999);
      matchFilter.created_at = { $gte: start, $lte: end };
    }

    const callLogs = await CallLog.aggregate([
      { $match: matchFilter },
      {
        $addFields: {
          batchCallObjId: {
            $cond: {
              if: {
                $and: [
                  { $ne: ["$batch_call_id", null] },
                  { $ne: ["$batch_call_id", ""] },
                ],
              },
              then: { $toObjectId: "$batch_call_id" },
              else: null,
            },
          },
        },
      },
      {
        $lookup: {
          from: "contacts",
          let: { batchId: "$batchCallObjId", phone: "$phone_number" },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $eq: ["$batchCallId", "$$batchId"] },
                    { $eq: ["$phoneNumber", "$$phone"] },
                  ],
                },
              },
            },
            { $limit: 1 },
          ],
          as: "contact_info",
        },
      },
      { $addFields: { contact_info: { $arrayElemAt: ["$contact_info", 0] } } },
      {
        $addFields: {
          rawDynamicData: {
            $cond: {
              if: {
                $and: [
                  { $ne: ["$contact_info.dynamicData", null] },
                  { $ne: ["$contact_info.dynamicData", ""] },
                ],
              },
              then: "$contact_info.dynamicData",
              else: {
                $cond: {
                  if: {
                    $and: [
                      { $ne: ["$dynamicData", null] },
                      { $ne: ["$dynamicData", ""] },
                    ],
                  },
                  then: "$dynamicData",
                  else: {},
                },
              },
            },
          },
        },
      },
      { $project: { batchCallObjId: 0, contact_info: 0 } },
      { $sort: { created_at: -1 } },
    ]);

    const processedCallLogs = callLogs.map((log) => ({
      ...log,
      dynamicData: parseDynamicData(log.rawDynamicData),
      rawDynamicData: undefined,
    }));

    // Create Excel workbook
    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet("Call Logs");
    if (processedCallLogs.length > 0) {
      const sample = {
        ...processedCallLogs[0],
        dynamicData: JSON.stringify(processedCallLogs[0].dynamicData || {}),
      };
      worksheet.columns = Object.keys(sample).map((key) => ({
        header: key,
        key,
      }));
      processedCallLogs.forEach((log) => {
        const sanitized = {};
        Object.entries(log).forEach(([k, v]) => {
          if (k === "dynamicData") {
            sanitized[k] = JSON.stringify(v || {});
          } else if (v === null || v === undefined) {
            sanitized[k] = "";
          } else if (typeof v === "object") {
            sanitized[k] = v.toString();
          } else {
            sanitized[k] = v;
          }
        });
        worksheet.addRow(sanitized);
      });
    }

    console.log('Excel rows:', worksheet.rowCount);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="call_logs.xlsx"');
    res.setHeader('Content-Encoding', 'identity');
    await workbook.xlsx.write(res);
    res.end();
    return;
  } catch (error) {
    console.error("Error exporting call logs to Excel:", error);
    res.status(500).json({ success: false, message: "Server Error" });
  }
};

export const getCallMetadata = async (req, res) => {
  try {
    const userId = req.user._id.toString();
    const timeframe = req.query.timeframe || '30d';
    const recentLimit = parseInt(req.query.recentLimit) || 10;

    const metadata = await CallLogsService.getCallMetadata(userId, { timeframe, recentLimit });

    const baseUrl = getBaseUrl(req, true);

    if (metadata.recentCalls && Array.isArray(metadata.recentCalls)) {
      metadata.recentCalls = await processCallLogsWithRecordings(metadata.recentCalls, baseUrl, userId);
    }

    res.status(200).json({
      success: true,
      data: metadata,
    });
  } catch (error) {
    console.error("Error fetching call metadata:", error);
    res.status(500).json({
      success: false,
      message: "Server Error",
    });
  }
};

export const getAllCallLogs = async (req, res) => {
  try {
    const userId = req.user._id.toString();
    const limit = parseInt(req.query.limit) || 50;
    const page = parseInt(req.query.page) || 1;
    const date = req.query.date;

    const result = await CallLogsService.getAllCallLogs(userId, { limit, page, date });

    res.status(200).json({
      success: true,
      ...result
    });
  } catch (error) {
    console.error("Error fetching user call logs:", error);
    res.status(500).json({
      success: false,
      message: "Server Error",
    });
  }
};

export const getAllCallLogsV2 = ErrorWrapper(async (req, res) => {
  const userId = req.user._id.toString();
  const startDate = req.query.startDate;
  const endDate = req.query.endDate;

  const data = await CallLogsService.getCallLogsByDateRange(userId, startDate, endDate);

  return res.status(200).json({ success: true, data: data });
});


export const getAgentStats = ErrorWrapper(async (req, res) => {
  const userId = req.user._id.toString();
  const data = await CallLogsService.getAgentStats(userId);
  return res.status(200).json({ success: true, data });
});


export const getAnalyticsData = async (req, res) => {
  try {
    const userId = req.user._id.toString();
    const timeframe = req.params.timeframe || "1m";

    const data = await CallLogsService.getAnalyticsData(userId, timeframe);

    const baseUrl = getBaseUrl(req, true);

    if (data && data.callLogs && Array.isArray(data.callLogs)) {
      data.callLogs = await processCallLogsWithRecordings(data.callLogs, baseUrl, userId);
    }

    res.status(200).json({ success: true, data });
  } catch (err) {
    console.error("Error building call dashboard:", err);
    res.status(500).json({ success: false, message: "Server Error" });
  }
};

export const getSpecificDayCallLogs = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const date = req.query.date;
    const userId = req.user._id.toString();

    const result = await CallLogsService.getSpecificDayCallLogs(
      userId, 
      date, 
      req.query, 
      { page, limit }
    );

    const baseUrl = getBaseUrl(req, true);

    const processedCallLogs = await processCallLogsWithRecordings(result.data || [], baseUrl, userId);
    result.data = processedCallLogs;
    res.status(200).json({
      success: true,
      ...result,
    });
  } catch (err) {
    console.error("Error fetching specific day call logs:", err);
    if (err.message === "Date is required" || err.message === "Invalid date format") {
      return res.status(400).json({ success: false, message: err.message });
    }
    res.status(500).json({ success: false, message: "Server Error" });
  }
};

export const getSpecificDateCallLogs = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const startDate = req.query.startDate;
    const endDate = req.query.endDate;
    const userId = req.user._id.toString();

    const result = await CallLogsService.getSpecificDateCallLogs(
      userId, 
      req.query, 
      { page, limit }
    );

    const baseUrl = getBaseUrl(req, true);

    const processedCallLogs = await processCallLogsWithRecordings(result.data || [], baseUrl, userId);
    result.data = processedCallLogs;
    res.status(200).json({
      success: true,
      ...result,
    });
  } catch (err) {
    console.error("Error fetching specific day call logs:", err);
    if (err.message === "Date is required" || err.message === "Invalid date format") {
      return res.status(400).json({ success: false, message: err.message });
    }
    res.status(500).json({ success: false, message: "Server Error" });
  }
};

export const exportUserCallsLogsExcel = async (req, res) => {
  try {
    const userId = req.user._id.toString();

    const data = await CallLogsService.getCallLogsForExport(userId, req.query);
    const { headers, rows } = await CallLogsService.generateCSVData(data);

    // Create CSV content
    const csvContent = await[
      headers.join(","), // Header row
      ...rows.map(row => row.join(",")) // Data rows
    ].join("\n");

    // Set response headers for CSV download
    res.setHeader("Content-Type", "text/csv");
    res.setHeader("Content-Disposition", `attachment; filename=call_logs.csv`);
    await res.send(csvContent);
  } catch (error) {
    console.error("Error exporting call logs to CSV:", error);
    if (error.message === "Date is required" || error.message === "Invalid date format") {
      return res.status(400).json({ success: false, message: error.message });
    }
    if (error.message === "No call logs found for the specified date") {
      return res.status(404).json({ success: false, message: error.message });
    }
    res.status(500).json({ success: false, message: "Server Error" });
  }
};
// Append a manual note to a call log (owner-scoped).
export const addCallNote = ErrorWrapper(async (req, res) => {  const userId = req.user._id.toString();
  const text = String(req.body?.text || "").trim().slice(0, 1000);
  if (!text) {
    return res.status(400).json({ success: false, message: "Note text is required" });
  }
  const log = await CallLog.findOneAndUpdate(
    { _id: req.params.id, owner: userId },
    { $push: { call_notes: { text, created_at: new Date() } } },
    { new: true }
  ).select("call_notes");
  if (!log) {
    return res.status(404).json({ success: false, message: "Call log not found" });
  }
  return res.status(200).json({ success: true, data: log.call_notes });
});

// ---- Batch export (conversational + static) ----

const findOwnedBatch = async (batchCallId, userId) => {
  if (!mongoose.Types.ObjectId.isValid(batchCallId)) return null;
  return BatchCall.findOne({ _id: batchCallId, owner: userId })
    .select("_id batchName campaignName agentId")
    .lean();
};

// Capture fields from the flow definition (labels + Yes/No options).
const flowCaptureFields = async (batch) => {
  let steps = [];
  try {
    const flow = batch?.agentId
      ? await Flow.findOne({ _id: batch.agentId }).select("static_flow").lean()
      : null;
    steps = flow?.static_flow?.steps || [];
  } catch {
    steps = [];
  }
  return (steps || [])
    .filter((s) => s?.field_key)
    .map((s) => ({
      key: String(s.field_key),
      label: String(s.question_label || s.field_key),
      options: (s.options || []).map((o) => ({
        label: String(o.label ?? o.value ?? ""),
        value: String(o.value ?? ""),
        digit: String(o.digit ?? ""),
      })),
    }));
};

const rowAnswerText = (row, key) => {
  const hit = (row.answers || []).find((a) => String(a.field || a.question_id || "") === key);
  if (hit) {
    const label = String(hit.label || hit.answer || "");
    return hit.digit ? `${label} (key ${hit.digit})` : label;
  }
  const raw = row.captured_fields?.[key];
  return raw === undefined || raw === null ? "" : String(raw);
};

const rowAnswerMatchValues = (row, key) => {
  const hit = (row.answers || []).find((a) => String(a.field || a.question_id || "") === key);
  const vals = new Set();
  if (hit) {
    [hit.answer, hit.label, hit.digit].forEach((v) => {
      if (v !== undefined && v !== null && String(v) !== "") vals.add(String(v).toLowerCase());
    });
  }
  const raw = row.captured_fields?.[key];
  if (raw !== undefined && raw !== null && String(raw) !== "") vals.add(String(raw).toLowerCase());
  return vals;
};

// Fields (with options) captured in a batch — feeds the page filter and the
// export dialog from one source of truth.
export const getBatchExportFields = ErrorWrapper(async (req, res) => {
  const batch = await findOwnedBatch(req.params.batchId, req.user._id);
  if (!batch) return res.status(404).json({ success: false, message: "Batch not found" });
  const fields = await flowCaptureFields(batch);
  const seen = new Set(fields.map((f) => f.key));
  const extra = new Map();
  const rows = await CallLog.find({ batch_call_id: String(batch._id) })
    .select("answers captured_fields")
    .lean();
  for (const row of rows) {
    for (const a of row.answers || []) {
      const k = String(a.field || a.question_id || "");
      if (!k || seen.has(k)) continue;
      if (!extra.has(k)) extra.set(k, { key: k, label: String(a.question || k), options: new Map() });
      const v = String(a.answer ?? "");
      if (v) extra.get(k).options.set(v, {
        label: String(a.label || v), value: v, digit: String(a.digit || ""),
      });
    }
    for (const k of Object.keys(row.captured_fields || {})) {
      if (!seen.has(k) && !extra.has(k)) extra.set(k, { key: k, label: k, options: new Map() });
    }
  }
  res.json({
    success: true,
    data: {
      fields: [...fields, ...[...extra.values()].map((e) => ({ ...e, options: [...e.options.values()] }))],
    },
  });
});

// Filtered Excel export of one batch run. Query: fields=a,b (default all),
// f_<key>=v1,v2 (match value/label/digit), outcome, recording=with|without.
export const exportBatchCallsExcel = ErrorWrapper(async (req, res) => {
  const batch = await findOwnedBatch(req.params.batchId, req.user._id);
  if (!batch) return res.status(404).json({ success: false, message: "Batch not found" });
  const flowFields = await flowCaptureFields(batch);

  let rows = await CallLog.find({ batch_call_id: String(batch._id) })
    .sort({ created_at: 1 })
    .limit(10000)
    .lean();

  const wanted = req.query.fields
    ? String(req.query.fields).split(",").map((s) => s.trim()).filter(Boolean)
    : null;
  const answerFilters = {};
  for (const [k, v] of Object.entries(req.query)) {
    if (k.startsWith("f_") && v) {
      answerFilters[k.slice(2)] = String(v).split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
    }
  }
  const outcomeFilter = String(req.query.outcome || "").toLowerCase();
  const recordingFilter = String(req.query.recording || "");

  rows = rows.filter((r) => {
    if (outcomeFilter && outcomeFilter !== "all outcomes" &&
        String(r.call_outcome || r.call_status || "").toLowerCase() !== outcomeFilter) return false;
    const url = r.recording_link || r.recording_info?.recording_url;
    if (recordingFilter === "with" && !url) return false;
    if (recordingFilter === "without" && url) return false;
    for (const [key, vals] of Object.entries(answerFilters)) {
      if (!vals.some((v) => rowAnswerMatchValues(r, key).has(v))) return false;
    }
    return true;
  });

  const flowKeys = flowFields.map((f) => f.key);
  const dataKeys = [...new Set(rows.flatMap((r) => Object.keys(r.captured_fields || {})))]
    .filter((k) => !flowKeys.includes(k));
  const fieldKeys = wanted && wanted.length
    ? [...flowKeys, ...dataKeys].filter((k) => wanted.includes(k))
    : [...flowKeys, ...dataKeys];
  const fieldByKey = new Map(flowFields.map((f) => [f.key, f]));

  const workbook = new ExcelJS.Workbook();
  const ws = workbook.addWorksheet("Calls");
  const baseCols = [
    { header: "Contact", key: "contact", width: 18 },
    { header: "Name", key: "name", width: 20 },
    { header: "Outcome", key: "outcome", width: 16 },
    { header: "Answered", key: "answered", width: 10 },
    { header: "Duration (s)", key: "duration", width: 13 },
    { header: "Cost (INR)", key: "cost", width: 12 },
    { header: "Date / Time", key: "date", width: 20 },
    { header: "Recording", key: "recording", width: 30 },
    { header: "Summary", key: "summary", width: 50 },
    { header: "Flow status", key: "flowStatus", width: 18 },
    { header: "Answers captured", key: "answersCaptured", width: 17 },
    { header: "Completed step", key: "completedStep", width: 15 },
  ];
  const fieldCols = fieldKeys.map((k) => ({
    header: fieldByKey.get(k)?.label || k, key: `field:${k}`, width: 22,
  }));
  ws.columns = [...baseCols, ...fieldCols];
  ws.getRow(1).font = { bold: true };
  ws.views = [{ state: "frozen", ySplit: 1 }];
  const lastCol = ws.getColumn(ws.columnCount).letter;
  ws.autoFilter = `A1:${lastCol}1`;

  for (const r of rows) {
    const url = r.recording_link || r.recording_info?.recording_url || "";
    const record = {
      contact: r.phone_number || "",
      name: r.customer_name || "",
      outcome: r.call_outcome || (r.answered ? "Answered" : r.call_status || ""),
      answered: r.answered ? "Yes" : "No",
      duration: r.call_duration_seconds ?? "",
      cost: r.cost_inr ?? "",
      date: r.created_at ? new Date(r.created_at) : "",
      recording: url ? { text: "Recording", hyperlink: url } : "",
      summary: r.call_summary || "",
      flowStatus: r.ivr_completed ? "Completed" : (r.static_playback?.status || r.call_outcome || "Incomplete"),
      answersCaptured: (r.answers || []).length,
      completedStep: r.static_completed_step !== undefined && r.static_completed_step !== null
        ? Number(r.static_completed_step) + 1 : "",
    };
    for (const k of fieldKeys) record[`field:${k}`] = rowAnswerText(r, k);
    ws.addRow(record);
  }
  if (rows.length) {
    ws.getColumn("date").numFmt = "dd-mmm-yyyy hh:mm";
  }

  const safeName = String(batch.batchName || "batch").replace(/[^\w\- ]+/g, "").trim().slice(0, 60) || "batch";
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="${safeName}-export.xlsx"`);
  res.setHeader("Content-Encoding", "identity");
  await workbook.xlsx.write(res);
  res.end();
});
