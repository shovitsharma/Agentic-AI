import mongoose from 'mongoose';
import Flow from '../models/Flow.js';
import MetaWhatsAppConnection from '../models/MetaWhatsAppConnection.js';
import { encryptSecret } from '../utils/vaultCrypto.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import ErrorWrapper from '../errors/ErrorWrapper.js';

const publicConnection = (connection) => ({
  connected: Boolean(connection),
  phone_number_id: connection?.phone_number_id || '',
  waba_id: connection?.waba_id || '',
  display_phone_number: connection?.display_phone_number || '',
  verified_name: connection?.verified_name || '',
  quality_rating: connection?.quality_rating || '',
  enabled: connection?.enabled !== false,
  last_validated_at: connection?.last_validated_at || null,
});

const ownedFlow = async (userId, flowId) => {
  if (!mongoose.Types.ObjectId.isValid(flowId)) throw new ErrorHandler(404, 'Employee not found');
  const flow = await Flow.findOne({ _id: flowId, user_id: userId }).select('_id').lean();
  if (!flow) throw new ErrorHandler(404, 'Employee not found');
  return flow;
};

export const getMetaWhatsAppStatus = ErrorWrapper(async (req, res) => {
  await ownedFlow(req.user._id, req.params.flowId);
  const connection = await MetaWhatsAppConnection.findOne({ owner: req.user._id, flow: req.params.flowId }).lean();
  res.json({ success: true, data: publicConnection(connection) });
});

export const connectMetaWhatsApp = ErrorWrapper(async (req, res) => {
  const { flowId } = req.params;
  await ownedFlow(req.user._id, flowId);
  const token = String(req.body?.access_token || '').trim();
  const phoneNumberId = String(req.body?.phone_number_id || '').trim();
  const wabaId = String(req.body?.waba_id || '').trim();
  if (token.length < 20) throw new ErrorHandler(400, 'A valid Meta access token is required');
  if (!/^\d{6,30}$/.test(phoneNumberId) || !/^\d{6,30}$/.test(wabaId)) {
    throw new ErrorHandler(400, 'Phone Number ID and WhatsApp Business Account ID must be numeric IDs');
  }

  const graphUrl = new URL(`https://graph.facebook.com/v20.0/${phoneNumberId}`);
  graphUrl.searchParams.set('fields', 'display_phone_number,verified_name,quality_rating');
  const graphResponse = await fetch(graphUrl, { headers: { Authorization: `Bearer ${token}` } });
  const graphData = await graphResponse.json().catch(() => ({}));
  if (!graphResponse.ok || graphData.error) {
    throw new ErrorHandler(400, graphData.error?.message || 'Meta could not validate this phone number');
  }

  const connection = await MetaWhatsAppConnection.findOneAndUpdate(
    { owner: req.user._id, flow: flowId },
    {
      owner: req.user._id, flow: flowId, phone_number_id: phoneNumberId, waba_id: wabaId,
      access_token: encryptSecret(token), display_phone_number: graphData.display_phone_number || '',
      verified_name: graphData.verified_name || '', quality_rating: graphData.quality_rating || '',
      enabled: true, last_validated_at: new Date(),
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
  res.json({ success: true, data: publicConnection(connection) });
});

export const disconnectMetaWhatsApp = ErrorWrapper(async (req, res) => {
  await ownedFlow(req.user._id, req.params.flowId);
  await MetaWhatsAppConnection.deleteOne({ owner: req.user._id, flow: req.params.flowId });
  res.json({ success: true, data: publicConnection(null) });
});
