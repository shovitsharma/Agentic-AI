import mongoose from 'mongoose';
import ErrorWrapper from '../errors/ErrorWrapper.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import MasterSheet from '../models/MasterSheet.js';
import MasterGroup from '../models/MasterGroup.js';
import MasterImportJob from '../models/MasterImportJob.js';
import { masterDataQueue } from '../config/queue.js';
import {
  detectMapping,
  makeErrorCsv,
  parseWorkbook,
  saveUpload,
  suggestFieldMapping
} from '../services/masterDataImportService.js';

const workspace = (req) => req.workspaceId || req.user._id;

const parseMapping = (raw) => {
  let mapping = raw;
  if (typeof raw === 'string') {
    try {
      mapping = JSON.parse(raw);
    } catch {
      throw new ErrorHandler(400, 'The column choices are not valid.');
    }
  }
  if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) {
    throw new ErrorHandler(400, 'Please choose which column has the phone number.');
  }
  const clean = {};
  for (const [key, value] of Object.entries(mapping)) {
    const column = Number(value);
    if (Number.isInteger(column) && column > 0) clean[String(key)] = column;
  }
  return clean;
};

const findSheet = async (req, id) => {
  if (!mongoose.isValidObjectId(id)) throw new ErrorHandler(404, 'List not found');
  const sheet = await MasterSheet.findOne({ _id: id, workspaceId: workspace(req) });
  if (!sheet) throw new ErrorHandler(404, 'List not found');
  return sheet;
};

export const previewImport = ErrorWrapper(async (req, res) => {
  if (!req.file) throw new ErrorHandler(400, 'Please choose an Excel or CSV file.');
  let parsed;
  try {
    parsed = await parseWorkbook(req.file.buffer, req.file.originalname);
  } catch (error) {
    throw new ErrorHandler(400, `This file could not be read: ${error.message}`);
  }
  if (!parsed.headers.length) throw new ErrorHandler(400, 'The first row must contain column names.');
  if (!parsed.totalRows) throw new ErrorHandler(400, 'This file has no rows with people in it.');

  let fields = [];
  if (req.body?.sheetId) {
    const sheet = await findSheet(req, req.body.sheetId);
    fields = sheet.fields;
  }
  const suggestedMapping = fields.length
    ? suggestFieldMapping(parsed.headers, fields)
    : detectMapping(parsed.headers);

  const sampleRows = parsed.rows.slice(0, 5).map((row) => ({
    rowNumber: row.rowNumber,
    values: parsed.headers.reduce((out, header) => {
      out[header.index] = row.values[header.index] ?? '';
      return out;
    }, {})
  }));

  res.json({
    success: true,
    data: {
      headers: parsed.headers,
      sampleRows,
      totalRows: parsed.totalRows,
      suggestedMapping
    }
  });
});

export const startImport = ErrorWrapper(async (req, res) => {
  if (!req.file) throw new ErrorHandler(400, 'Please choose an Excel or CSV file.');
  if (!req.body?.sheetId) throw new ErrorHandler(400, 'Please choose which list these people belong to.');
  const sheet = await findSheet(req, req.body.sheetId);
  const mapping = parseMapping(req.body?.mapping);
  if (!mapping.phone) throw new ErrorHandler(400, 'Please choose which column has the phone number.');

  let group = null;
  if (req.body?.groupId) {
    if (!mongoose.isValidObjectId(req.body.groupId)) throw new ErrorHandler(404, 'Group not found');
    group = await MasterGroup.findOne({ _id: req.body.groupId, workspaceId: workspace(req) });
    if (!group) throw new ErrorHandler(404, 'Group not found');
  }

  const existing = await MasterImportJob.findOne({
    workspaceId: workspace(req),
    sheetId: sheet._id,
    status: { $in: ['queued', 'processing'] }
  }).lean();
  if (existing) throw new ErrorHandler(409, 'This list is already receiving another file. Wait for it to finish.');

  const fileId = await saveUpload(req.file.buffer, req.file.originalname);
  const job = await MasterImportJob.create({
    workspaceId: workspace(req),
    sheetId: sheet._id,
    groupId: group?._id || null,
    fileName: req.file.originalname,
    fileId,
    mapping,
    duplicatePolicy: req.body?.duplicatePolicy === 'overwrite' ? 'overwrite' : 'skip',
    createdBy: req.user._id
  });

  await MasterSheet.updateOne({ _id: sheet._id }, { $set: { lastImportJobId: job._id } });
  await masterDataQueue.add('processMasterImport', { jobId: String(job._id) }, {
    jobId: `master-import-${job._id}`
  });

  res.status(202).json({ success: true, data: { job } });
});

export const getImportJob = ErrorWrapper(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(404, 'Import not found');
  const job = await MasterImportJob.findOne({ _id: req.params.id, workspaceId: workspace(req) }).lean();
  if (!job) throw new ErrorHandler(404, 'Import not found');
  res.json({ success: true, data: { job } });
});

export const downloadImportErrors = ErrorWrapper(async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(404, 'Import not found');
  const job = await MasterImportJob.findOne({ _id: req.params.id, workspaceId: workspace(req) }).lean();
  if (!job) throw new ErrorHandler(404, 'Import not found');
  const csv = makeErrorCsv(job.errorSamples || []);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${job.fileName.replace(/[^a-z0-9_-]+/gi, '-')}-problems.csv"`);
  res.send(csv);
});
