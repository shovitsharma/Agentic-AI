import crypto from 'crypto';
import { Readable } from 'stream';
import axios from 'axios';
import cloudinary from '../config/cloudinary.js';
import StaticAudioAsset from '../models/StaticAudioAsset.js';
import Flow from '../models/Flow.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import ErrorWrapper from '../errors/ErrorWrapper.js';
import { staticCallsEnabled } from '../utils/staticFlow.js';

const requireFeature = () => {
  if (!staticCallsEnabled()) throw new ErrorHandler(404, 'Static audio calls are not enabled.');
};

const serialize = (asset, assignments = []) => ({
  id: String(asset._id), name: asset.name, format: asset.format, mime_type: asset.mimeType,
  size_bytes: asset.sizeBytes, duration_seconds: asset.durationSeconds, checksum: asset.checksum,
  status: asset.status, created_at: asset.createdAt, updated_at: asset.updatedAt,
  assignment_count: assignments.length,
  assigned_agents: assignments.map((flow) => ({ id: String(flow._id), name: flow.flow_id })),
});

export const uploadAudioAsset = ErrorWrapper(async (req, res) => {
  requireFeature();
  if (!req.file) throw new ErrorHandler(400, 'Choose an MP3, WAV, M4A, OGG, or AAC file.');
  const checksum = crypto.createHash('sha256').update(req.file.buffer).digest('hex');
  const publicId = `static-audio/${req.user._id}/${crypto.randomUUID()}`;

  const uploaded = await new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream({
      resource_type: 'video', type: 'authenticated', public_id: publicId,
      overwrite: false, use_filename: false,
    }, (error, result) => error ? reject(error) : resolve(result));
    Readable.from(req.file.buffer).pipe(stream);
  });

  const duration = Number(uploaded.duration);
  if (!Number.isFinite(duration) || duration <= 0 || duration > 300) {
    await cloudinary.uploader.destroy(uploaded.public_id, { resource_type: 'video', type: 'authenticated' }).catch(() => {});
    throw new ErrorHandler(400, 'Audio must be readable and no longer than five minutes.');
  }
  const asset = await StaticAudioAsset.create({
    owner: req.user._id,
    name: String(req.body.name || req.file.originalname).trim().slice(0, 120),
    publicId: uploaded.public_id, version: uploaded.version, format: uploaded.format,
    mimeType: req.file.mimetype, sizeBytes: req.file.size, durationSeconds: duration,
    checksum, status: 'ready',
  });
  res.status(201).json({ success: true, data: serialize(asset) });
});

export const listAudioAssets = ErrorWrapper(async (req, res) => {
  requireFeature();
  const assets = await StaticAudioAsset.find({ owner: req.user._id, status: { $ne: 'archived' } }).sort({ createdAt: -1 }).lean();
  const flows = await Flow.find({ user_id: req.user._id, outbound_mode: 'static' }).select('flow_id static_flow').lean();
  res.json({ success: true, data: assets.map((asset) => serialize(asset, flows.filter((flow) => JSON.stringify(flow.static_flow || {}).includes(String(asset._id))))) });
});

export const previewAudioAsset = ErrorWrapper(async (req, res) => {
  requireFeature();
  const asset = await StaticAudioAsset.findOne({ _id: req.params.id, owner: req.user._id, status: 'ready' }).lean();
  if (!asset) throw new ErrorHandler(404, 'Audio recording not found.');
  const url = cloudinary.utils.private_download_url(asset.publicId, asset.format, {
    resource_type: 'video', type: 'authenticated', expires_at: Math.floor(Date.now() / 1000) + 300,
  });
  let upstream;
  try {
    upstream = await axios.get(url, { responseType: 'stream', timeout: 20000 });
  } catch (error) {
    console.error(`[AudioAsset] preview download failed for ${asset._id}:`, error.message);
    throw new ErrorHandler(502, 'Could not load this recording from storage.');
  }

  res.status(200);
  res.set('Content-Type', asset.mimeType || 'application/octet-stream');
  if (upstream.headers['content-length']) res.set('Content-Length', upstream.headers['content-length']);
  res.set('Content-Disposition', `inline; filename="${String(asset.name).replace(/[^A-Za-z0-9._-]/g, '_')}.${String(asset.format).replace(/[^A-Za-z0-9]/g, '')}"`);
  res.set('Cache-Control', 'private, max-age=300');
  upstream.data.on('error', (error) => {
    console.error(`[AudioAsset] preview stream failed for ${asset._id}:`, error.message);
    if (res.headersSent) res.destroy(error);
    else res.status(502).end();
  });
  res.on('close', () => {
    if (!res.writableEnded) upstream.data.destroy();
  });
  upstream.data.pipe(res);
});

export const renameAudioAsset = ErrorWrapper(async (req, res) => {
  requireFeature();
  const name = String(req.body.name || '').trim();
  if (!name || name.length > 120) throw new ErrorHandler(400, 'Name must be between 1 and 120 characters.');
  const asset = await StaticAudioAsset.findOneAndUpdate({ _id: req.params.id, owner: req.user._id, status: 'ready' }, { name }, { new: true });
  if (!asset) throw new ErrorHandler(404, 'Audio recording not found.');
  res.json({ success: true, data: serialize(asset) });
});

export const deleteAudioAsset = ErrorWrapper(async (req, res) => {
  requireFeature();
  const asset = await StaticAudioAsset.findOne({ _id: req.params.id, owner: req.user._id, status: 'ready' });
  if (!asset) throw new ErrorHandler(404, 'Audio recording not found.');
  const assigned = await Flow.exists({ user_id: req.user._id, outbound_mode: 'static', $or: [
    { 'static_flow.steps.audio_asset_id': String(asset._id) },
    { 'static_flow.steps.prompt_audio_asset_id': String(asset._id) },
    { 'static_flow.steps.confirmation_audio_asset_id': String(asset._id) },
  ] });
  if (assigned) throw new ErrorHandler(409, 'This recording is assigned to a static call. Remove it from the flow first.');
  const removed = await cloudinary.uploader.destroy(asset.publicId, {
    resource_type: 'video', type: 'authenticated', invalidate: true,
  });
  if (!['ok', 'not found'].includes(removed?.result)) {
    throw new ErrorHandler(502, 'Could not remove the recording from storage. Please try again.');
  }
  await StaticAudioAsset.deleteOne({ _id: asset._id, owner: req.user._id });
  res.json({ success: true });
});
