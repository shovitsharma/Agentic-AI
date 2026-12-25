import mongoose from 'mongoose';
import ErrorWrapper from '../errors/ErrorWrapper.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import WhatsAppConnection from '../models/WhatsAppConnection.js';
import WhatsAppTemplate from '../models/WhatsAppTemplate.js';
import { decryptSecret } from '../utils/vaultCrypto.js';
import libraryTemplates from '../constants/whatsappLibraryTemplates.js';
import WhatsAppAutomation from '../models/WhatsAppAutomation.js';

const connectionFor = async (req) => {
  const connection = await WhatsAppConnection.findOne({ workspaceId: req.workspaceId || req.user._id, status: 'connected' }).select('+accessToken').lean();
  if (!connection) throw new ErrorHandler(409, 'Connect a WhatsApp Business account first');
  return connection;
};
const workspace = (req) => req.workspaceId || req.user._id;
const templateVariables = (text) => Array.from(String(text || '').matchAll(/\{\{(\d+)\}\}/g), (match) => Number(match[1]));
const validateComponents = (components) => {
  if (!components.length) throw new ErrorHandler(400, 'Template needs at least a body component');
  const byType = {};
  for (const component of components) {
    if (component && typeof component === 'object' && component.type) byType[String(component.type).toUpperCase()] = component;
  }
  const body = byType.BODY;
  if (!body || !String(body.text || '').trim()) throw new ErrorHandler(400, 'Template body text is required');
  if (String(body.text).length > 1024) throw new ErrorHandler(400, 'Template body must be 1024 characters or fewer');
  const bodyVars = templateVariables(body.text).sort((a, b) => a - b);
  for (let index = 0; index < bodyVars.length; index += 1) {
    if (bodyVars[index] !== index + 1) throw new ErrorHandler(400, 'Template variables must be sequential starting at {{1}} with no gaps');
  }
  const bodyExample = body.example?.body_text?.[0];
  const exampleCount = Array.isArray(bodyExample) ? bodyExample.length : 0;
  if (bodyVars.length && exampleCount !== bodyVars.length) throw new ErrorHandler(400, `Template body has ${bodyVars.length} variable(s) but ${exampleCount} example value(s). Fill an example for every variable.`);
  if (!bodyVars.length && exampleCount) throw new ErrorHandler(400, 'Template body has no variables but an example was provided');
  const header = byType.HEADER;
  if (header) {
    const format = String(header.format || '').toUpperCase();
    if (!['TEXT', 'IMAGE', 'VIDEO', 'DOCUMENT'].includes(format)) throw new ErrorHandler(400, 'Header format must be TEXT, IMAGE, VIDEO, or DOCUMENT');
    if (format === 'TEXT') {
      if (!String(header.text || '').trim()) throw new ErrorHandler(400, 'Header text is required');
      if (String(header.text).length > 60) throw new ErrorHandler(400, 'Header text must be 60 characters or fewer');
      const headerVars = templateVariables(header.text);
      if (headerVars.length > 1) throw new ErrorHandler(400, 'Text headers support at most one variable');
      if (headerVars.length && !header.example) throw new ErrorHandler(400, 'Text header variables need an example value');
    } else {
      const handles = header.example?.header_handle;
      const handle = Array.isArray(handles) ? String(handles[0] || '').trim() : '';
      if (!handle) throw new ErrorHandler(400, 'Media headers need an uploaded file. Upload the header image or video again.');
      if (/^\d+$/.test(handle) || /^https?:\/\//i.test(handle)) throw new ErrorHandler(400, 'This header file reference is invalid. Re-upload the header image or video, then save again.');
    }
  }
  const footer = byType.FOOTER;
  if (footer && String(footer.text || '').length > 60) throw new ErrorHandler(400, 'Footer text must be 60 characters or fewer');
  const buttonsComponent = byType.BUTTONS;
  if (buttonsComponent) {
    const buttons = Array.isArray(buttonsComponent.buttons) ? buttonsComponent.buttons : [];
    if (!buttons.length) throw new ErrorHandler(400, 'Buttons component must contain at least one button');
    if (buttons.length > 10) throw new ErrorHandler(400, 'Templates support at most 10 buttons');
    buttons.forEach((button, index) => {
      const label = `Button ${index + 1}`;
      const type = String(button?.type || '').toUpperCase();
      if (!String(button?.text || '').trim()) throw new ErrorHandler(400, `${label} needs text`);
      if (type === 'URL') {
        if (!/^https?:\/\//i.test(String(button.url || '').trim())) throw new ErrorHandler(400, `${label} needs an http(s) URL`);
      } else if (type === 'PHONE_NUMBER') {
        if (!/^\+[1-9]\d{7,14}$/.test(String(button.phone_number || '').trim())) throw new ErrorHandler(400, `${label} needs a phone number in E.164 format (e.g. +14155552671)`);
      } else if (type !== 'QUICK_REPLY') {
        throw new ErrorHandler(400, `${label} has an unsupported type. Use QUICK_REPLY, URL, or PHONE_NUMBER.`);
      }
    });
  }
};
const clean = (body = {}) => {
  const name = String(body.name || '').trim().toLowerCase();
  if (!name) throw new ErrorHandler(400, 'Template name is required');
  if (!/^[a-z0-9_]+$/.test(name)) throw new ErrorHandler(400, 'Template name must contain lowercase letters, numbers, and underscores');
  if (name.length > 512) throw new ErrorHandler(400, 'Template name must be 512 characters or fewer');
  const language = String(body.language || body.languageCode || 'en_US').trim();
  if (!/^[a-z]{2}(_[A-Z]{2})?$/.test(language)) throw new ErrorHandler(400, `Language "${language}" is invalid. Use a Meta locale code like en_US.`);
  const category = String(body.category || 'UTILITY').toUpperCase();
  if (!['MARKETING', 'UTILITY', 'AUTHENTICATION'].includes(category)) throw new ErrorHandler(400, `Category "${category}" is invalid. Choose MARKETING, UTILITY, or AUTHENTICATION.`);
  const components = Array.isArray(body.components) ? body.components : [];
  validateComponents(components);
  return { name, language, category, components };
};
const graph = async (connection, path, options = {}) => {
  const response = await fetch(`https://graph.facebook.com/v24.0/${path}`, { ...options, headers: { Authorization: `Bearer ${decryptSecret(connection.accessToken)}`, 'Content-Type': 'application/json', ...(options.headers || {}) } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.error) {
    const meta = data.error || {};
    const traceId = data.fbtrace_id || meta.fbtrace_id || '';
    const detailBits = [`Meta code ${meta.code || response.status}`, meta.error_subcode ? `subcode ${meta.error_subcode}` : '', traceId ? `trace ${traceId}` : ''].filter(Boolean).join(' ');
    const error = new ErrorHandler(400, `${meta.message || 'Meta template request failed'}${detailBits ? ` (${detailBits})` : ''}`);
    error.details = { code: meta.code ?? null, error_subcode: meta.error_subcode ?? null, ...(meta.error_data ? { error_data: meta.error_data } : {}), ...(traceId ? { fbtrace_id: traceId } : {}) };
    throw error;
  }
  return data;
};

const findMetaTemplate = async (connection, name, language) => {
  let url = `https://graph.facebook.com/v24.0/${connection.wabaId}/message_templates?limit=250`;
  const token = decryptSecret(connection.accessToken);
  for (let pages = 0; pages < 10; pages += 1) {
    const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.error) throw new ErrorHandler(400, data.error?.message || 'Meta template lookup failed');
    const found = (Array.isArray(data.data) ? data.data : []).find((item) => item.name === name && (item.language || 'en_US') === language);
    if (found) return found;
    if (!data.paging?.next) return null;
    url = data.paging.next;
  }
  return null;
};
const postTemplateToMeta = async (connection, values) => {
  const payload = { name: values.name, language: values.language, category: values.category, components: values.components };
  try {
    const meta = await graph(connection, `${connection.wabaId}/message_templates`, { method: 'POST', body: JSON.stringify(payload) });
    return { meta, alreadyExisted: false };
  } catch (error) {
    // Subcode 2388024 = "Content in This Language Already Exists". Recover by
    // syncing the existing Meta template instead of failing the request.
    if (error.details?.error_subcode !== 2388024) throw error;
    const existing = await findMetaTemplate(connection, values.name, values.language);
    if (!existing?.id) throw error;
    return { meta: { id: existing.id, status: existing.status }, alreadyExisted: true, existing };
  }
};

export const listTemplates = ErrorWrapper(async (req, res) => {
  const connection = await connectionFor(req);
  const filter = { workspaceId: workspace(req), wabaId: connection.wabaId };
  if (req.query.status) filter.status = req.query.status;
  if (req.query.search) filter.name = new RegExp(String(req.query.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 20, 1), 100);
  const [templates, total] = await Promise.all([
    WhatsAppTemplate.find(filter).sort({ updatedAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    WhatsAppTemplate.countDocuments(filter),
  ]);
  res.json({ success: true, data: { templates: templates.map((template) => ({ ...template, id: String(template._id) })), total, page, totalPages: Math.ceil(total / limit) } });
});

export const listTemplateLibrary = ErrorWrapper(async (req, res) => {
  const search = String(req.query.search || '').trim().toLowerCase();
  const category = String(req.query.category || '').trim().toUpperCase();
  const templates = libraryTemplates.filter((item) => (!search || `${item.name} ${item.preview}`.toLowerCase().includes(search)) && (!category || item.category === category));
  res.json({ success: true, data: { templates, items: templates, total: templates.length } });
});

export const createTemplate = ErrorWrapper(async (req, res) => {
  const connection = await connectionFor(req);
  const values = clean(req.body);
  const buttonAutomations = Array.isArray(req.body?.button_automations) ? req.body.button_automations : [];
  const isDraft = req.body?.draft === true || req.body?.isDraft === true;
  let meta = {};
  let alreadyExisted = false;
  if (!isDraft) {
    const posted = await postTemplateToMeta(connection, values);
    meta = posted.meta;
    alreadyExisted = posted.alreadyExisted;
    if (posted.existing) values.components = posted.existing.components || values.components;
  }
  const template = await WhatsAppTemplate.findOneAndUpdate({ workspaceId: workspace(req), wabaId: connection.wabaId, name: values.name, language: values.language }, { $set: { ...values, metaId: meta.id || '', status: meta.status || 'DRAFT' }, $setOnInsert: { workspaceId: workspace(req), wabaId: connection.wabaId } }, { upsert: true, new: true, setDefaultsOnInsert: true }).lean();
  await syncButtonAutomations(req, values.name, buttonAutomations);
  res.status(alreadyExisted ? 200 : 201).json({ success: true, ...(alreadyExisted ? { alreadyExisted: true, message: 'Template already exists in Meta. Synced it to your list.' } : {}), data: { ...template, id: String(template._id) } });
});

export const updateTemplate = ErrorWrapper(async (req, res) => {
  const connection = await connectionFor(req);
  if (!mongoose.isValidObjectId(req.params.id)) throw new ErrorHandler(404, 'Template not found');
  const values = clean(req.body);
  const buttonAutomations = Array.isArray(req.body?.button_automations) ? req.body.button_automations : [];
  const filter = { _id: req.params.id, workspaceId: workspace(req), wabaId: connection.wabaId };
  const existing = await WhatsAppTemplate.findOne(filter).lean();
  if (!existing) throw new ErrorHandler(404, 'Template not found');
  if (values.name !== existing.name) throw new ErrorHandler(400, 'Template names cannot be changed after creation');
  const isDraft = req.body?.draft === true || req.body?.isDraft === true;
  if (existing.metaId && values.language !== existing.language) throw new ErrorHandler(400, 'Template languages cannot be changed after Meta registration');
  // Meta only allows editing APPROVED, REJECTED, or PAUSED templates. Refresh
  // the status first so a locally stale PENDING doesn't block an approved template.
  if (existing.metaId && !isDraft && !['APPROVED', 'REJECTED', 'PAUSED'].includes(existing.status)) {
    let status = existing.status;
    try {
      const fresh = await graph(connection, `${existing.metaId}?fields=status`);
      if (fresh?.status) {
        status = fresh.status;
        await WhatsAppTemplate.updateOne(filter, { $set: { status: fresh.status } });
      }
    } catch { /* fall through to the friendly error below */ }
    if (!['APPROVED', 'REJECTED', 'PAUSED'].includes(status)) {
      throw new ErrorHandler(409, status === 'PENDING'
        ? 'This template is still under Meta review. You can edit it after Meta approves or rejects it.'
        : `Templates with status ${status} cannot be edited.`);
    }
  }
  let meta = {};
  let alreadyExisted = false;
  if (!isDraft) {
    if (existing.metaId) {
      meta = await graph(connection, existing.metaId, { method: 'POST', body: JSON.stringify({ category: values.category, components: values.components }) });
    } else if (existing.status !== 'DRAFT') {
      throw new ErrorHandler(409, 'Template has no Meta ID. Sync templates before editing it.');
    } else {
      const posted = await postTemplateToMeta(connection, values);
      meta = posted.meta;
      alreadyExisted = posted.alreadyExisted;
      if (posted.existing) values.components = posted.existing.components || values.components;
    }
  }
  const template = await WhatsAppTemplate.findOneAndUpdate(filter, { $set: { ...values, ...(meta.id ? { metaId: meta.id } : {}), status: meta.status || (isDraft ? 'DRAFT' : (existing.metaId ? 'PENDING' : existing.status || 'PENDING')) } }, { new: true, runValidators: true }).lean();
  await syncButtonAutomations(req, values.name, buttonAutomations);
  res.json({ success: true, ...(alreadyExisted ? { alreadyExisted: true, message: 'Template already exists in Meta. Synced it to your list.' } : {}), data: { ...template, id: String(template._id) } });
});

const syncButtonAutomations = async (req, templateName, definitions) => {
  const scopeFilter = { workspaceId: workspace(req), 'triggerCondition.templateName': templateName, triggerType: 'button_reply' };
  await WhatsAppAutomation.deleteMany(scopeFilter);
  const valid = definitions.filter((item) => String(item?.button_payload || item?.buttonPayload || '').trim() && String(item?.action_type || item?.actionType || '').trim());
  if (!valid.length) return;
  await WhatsAppAutomation.insertMany(valid.slice(0, 20).map((item, index) => ({
    workspaceId: workspace(req), name: `${templateName} button ${index + 1}`.slice(0, 120), triggerType: 'button_reply',
    triggerCondition: { templateName, buttonPayload: String(item.button_payload || item.buttonPayload).trim() },
    actionType: String(item.action_type || item.actionType).trim(), actionData: String(item.action_type || item.actionType).trim() === 'send_template' ? { templateName: String((item.action_data || item.actionData || {}).templateName || (item.action_data || item.actionData || {}).message || '').trim() } : (item.action_data || item.actionData || {}), enabled: true,
  })), { ordered: false });
};

export const deleteTemplate = ErrorWrapper(async (req, res) => {
  const connection = await connectionFor(req);
  const filter = { workspaceId: workspace(req), wabaId: connection.wabaId, $or: [{ name: String(req.params.name) }, ...(mongoose.isValidObjectId(req.params.name) ? [{ _id: req.params.name }] : [])] };
  const template = await WhatsAppTemplate.findOne(filter).lean();
  if (!template) throw new ErrorHandler(404, 'Template not found');
  if (template.name) await graph(connection, `${connection.wabaId}/message_templates?name=${encodeURIComponent(template.name)}`, { method: 'DELETE' });
  await WhatsAppTemplate.deleteOne({ _id: template._id });
  res.json({ success: true, data: { deleted: true, id: String(template._id) } });
});

export const syncTemplates = ErrorWrapper(async (req, res) => {
  const connection = await connectionFor(req);
  const response = await fetch(`https://graph.facebook.com/v24.0/${connection.wabaId}/message_templates`, { headers: { Authorization: `Bearer ${decryptSecret(connection.accessToken)}` } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.error) throw new ErrorHandler(400, data.error?.message || 'Meta template sync failed');
  let templates = Array.isArray(data.data) ? data.data : [];
  let next = data.paging?.next;
  while (next) {
    const nextResponse = await fetch(next, { headers: { Authorization: `Bearer ${decryptSecret(connection.accessToken)}` } });
    const nextData = await nextResponse.json().catch(() => ({}));
    if (!nextResponse.ok || nextData.error) throw new ErrorHandler(400, nextData.error?.message || 'Meta template pagination failed');
    templates = templates.concat(Array.isArray(nextData.data) ? nextData.data : []);
    next = nextData.paging?.next;
  }
  for (const item of templates) {
    const filter = { workspaceId: workspace(req), wabaId: connection.wabaId, name: item.name, language: item.language || 'en_US' };
    const existing = await WhatsAppTemplate.findOne(filter).select('status').lean();
    await WhatsAppTemplate.findOneAndUpdate(filter, { $set: { metaId: item.id || '', category: item.category || 'UTILITY', components: item.components || [], ...(existing?.status === 'DRAFT' ? {} : { status: item.status || 'PENDING' }) }, $setOnInsert: { ...filter } }, { upsert: true, setDefaultsOnInsert: true });
  }
  res.json({ success: true, data: { synced: templates.length } });
});
