import ErrorWrapper from '../errors/ErrorWrapper.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import User from '../models/User.js';
import { encryptSecret, maskSecret } from '../utils/vaultCrypto.js';

const ownerId = (req) => req.workspaceId || req.user._id;
export const getAiBot = ErrorWrapper(async (req, res) => {
  const user = await User.findById(ownerId(req)).select('+whatsappAiBot.groqApiKey').lean();
  if (!user) throw new ErrorHandler(404, 'Workspace not found');
  const settings = user.whatsappAiBot || {};
  res.json({ success: true, data: { enabled: !!settings.enabled, systemPrompt: settings.systemPrompt || '', servicesAndPrices: settings.servicesAndPrices || '', model: settings.model || '', hasCustomKey: Boolean(settings.groqApiKey), apiKey: settings.groqApiKey ? maskSecret() : '' } });
});
export const updateAiBot = ErrorWrapper(async (req, res) => {
  if (!['owner', 'admin'].includes(req.whatsappRole || 'owner')) throw new ErrorHandler(403, 'Only workspace administrators can change AI settings');
  const update = {};
  if (req.body?.enabled !== undefined) { if (typeof req.body.enabled !== 'boolean') throw new ErrorHandler(400, 'enabled must be a boolean'); update['whatsappAiBot.enabled'] = req.body.enabled; }
  if (req.body?.systemPrompt !== undefined) update['whatsappAiBot.systemPrompt'] = String(req.body.systemPrompt).slice(0, 4000);
  if (req.body?.servicesAndPrices !== undefined) update['whatsappAiBot.servicesAndPrices'] = String(req.body.servicesAndPrices).slice(0, 4000);
  if (req.body?.model !== undefined) update['whatsappAiBot.model'] = String(req.body.model).slice(0, 120);
  const operation = { $set: update };
  if (req.body?.groqApiKey !== undefined) { const key = String(req.body.groqApiKey || '').trim(); if (key) update['whatsappAiBot.groqApiKey'] = encryptSecret(key); else operation.$unset = { 'whatsappAiBot.groqApiKey': 1 }; }
  const user = await User.findByIdAndUpdate(ownerId(req), operation, { new: true }).select('+whatsappAiBot.groqApiKey').lean();
  if (!user) throw new ErrorHandler(404, 'Workspace not found');
  res.json({ success: true, data: { enabled: user.whatsappAiBot?.enabled, hasCustomKey: Boolean(user.whatsappAiBot?.groqApiKey) } });
});
