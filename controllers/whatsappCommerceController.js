import ErrorWrapper from '../errors/ErrorWrapper.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import WhatsAppConnection from '../models/WhatsAppConnection.js';
import WhatsAppContact from '../models/WhatsAppContact.js';
import WhatsAppConversation from '../models/WhatsAppConversation.js';
import WhatsAppMessage from '../models/WhatsAppMessage.js';
import { decryptSecret } from '../utils/vaultCrypto.js';

const connectionFor = async (req) => { const connection = await WhatsAppConnection.findOne({ workspaceId: req.workspaceId || req.user._id, status: 'connected', ...(req.query.phoneNumberId ? { phoneNumberId: String(req.query.phoneNumberId) } : {}) }).select('+accessToken').lean(); if (!connection) throw new ErrorHandler(409, 'Connect a WhatsApp Business account first'); return connection; };
const graph = async (connection, path, options = {}) => { const response = await fetch(`https://graph.facebook.com/v24.0/${path}`, { ...options, signal: options.signal || AbortSignal.timeout(15000), headers: { Authorization: `Bearer ${decryptSecret(connection.accessToken)}`, 'Content-Type': 'application/json', ...(options.headers || {}) } }); const data = await response.json().catch(() => ({})); if (!response.ok || data.error) throw new ErrorHandler(502, data.error?.message || 'Meta commerce request failed'); return data; };
export const getCatalogInfo = ErrorWrapper(async (req, res) => {
  const connection = await connectionFor(req);
  let data;
  try {
    data = await graph(connection, `${connection.wabaId}/commerce_settings`);
  } catch (error) {
    // Meta has no commerce_settings edge for most WABAs (#100). Degrade to
    // an empty catalog instead of 502ing the whole products page.
    if (String(error?.message || '').includes('nonexisting field')) {
      const empty = { catalog_id: '', is_cart_enabled: false, is_catalog_visible: false, unsupported: true };
      return res.json({ success: true, data: empty, ...empty, raw: {} });
    }
    throw error;
  }
  const catalog = data.data?.[0] || {}; const result = { catalog_id: catalog.catalog_id || '', is_cart_enabled: Boolean(catalog.is_cart_enabled), is_catalog_visible: Boolean(catalog.is_catalog_visible) }; res.json({ success: true, data: result, ...result, raw: data });
});
export const updateCatalogInfo = ErrorWrapper(async (req, res) => {
  const connection = await connectionFor(req);
  const payload = {};
  if (req.body?.is_cart_enabled !== undefined) payload.is_cart_enabled = Boolean(req.body.is_cart_enabled);
  if (req.body?.is_catalog_visible !== undefined) payload.is_catalog_visible = Boolean(req.body.is_catalog_visible);
  if (req.body?.catalog_id !== undefined) {
    const catalogId = String(req.body.catalog_id).trim();
    if (!/^\d{6,30}$/.test(catalogId)) throw new ErrorHandler(400, 'Catalog ID is invalid');
    payload.catalog_id = catalogId;
  }
  if (!Object.keys(payload).length) throw new ErrorHandler(400, 'At least one catalogue setting is required');
  const data = await graph(connection, `${connection.wabaId}/commerce_settings`, { method: 'POST', body: JSON.stringify(payload) });
  res.json({ success: true, data });
});
export const listProducts = ErrorWrapper(async (req, res) => { const connection = await connectionFor(req); const catalogId = String(req.query.catalogId || ''); if (!catalogId) throw new ErrorHandler(400, 'catalogId is required'); const data = await graph(connection, `${catalogId}/products?fields=id,name,description,image_url,price,currency,retailer_id,availability,condition`); res.json({ success: true, data: data.data || [], paging: data.paging }); });
export const listProductSets = ErrorWrapper(async (req, res) => { const connection = await connectionFor(req); const catalogId = String(req.query.catalogId || ''); if (!catalogId) throw new ErrorHandler(400, 'catalogId is required'); const data = await graph(connection, `${catalogId}/product_sets`); res.json({ success: true, data: data.data || [], paging: data.paging }); });
const sendInteractive = async (req, payload) => {
  const connection = await connectionFor(req);
  const to = String(req.body?.to || '').trim();
  if (!/^\+[1-9]\d{7,14}$/.test(to)) throw new ErrorHandler(400, 'to must be an E.164 phone number');
  const workspaceId = req.workspaceId || req.user._id;
  const idempotencyKey = String(req.headers['idempotency-key'] || req.body?.idempotencyKey || '').trim().slice(0, 200);
  const preview = payload.interactive?.type === 'product' ? `Product ${payload.interactive.action?.product_retailer_id || ''}` : 'Product list';
  if (idempotencyKey) {
    const existing = await WhatsAppMessage.findOne({ workspaceId, idempotencyKey }).select('providerMessageId status').lean();
    if (existing) return { duplicate: true, messages: existing.providerMessageId ? [{ id: existing.providerMessageId }] : [], status: existing.status };
  }
  const contact = await WhatsAppContact.findOne({ workspaceId, phone: to }).select('_id').lean();
  const conversation = contact ? await WhatsAppConversation.findOne({ workspaceId, contactId: contact._id }).select('_id lastInboundAt').lean() : null;
  if (!conversation?.lastInboundAt || Date.now() - new Date(conversation.lastInboundAt).getTime() > 24 * 60 * 60 * 1000) throw new ErrorHandler(409, 'The WhatsApp customer-service window has expired; wait for an inbound message or use an approved template');
  let message;
  try {
    message = await WhatsAppMessage.create({ workspaceId, conversationId: conversation._id, direction: 'outbound', type: 'interactive', text: preview, status: 'sending', idempotencyKey: idempotencyKey || undefined });
  } catch (error) {
    if (error?.code !== 11000 || !idempotencyKey) throw error;
    const existing = await WhatsAppMessage.findOne({ workspaceId, idempotencyKey }).select('providerMessageId status').lean();
    return { duplicate: true, messages: existing?.providerMessageId ? [{ id: existing.providerMessageId }] : [], status: existing?.status };
  }
  try {
    const data = await graph(connection, `${connection.phoneNumberId}/messages`, { method: 'POST', body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to, ...payload }) });
    const providerMessageId = data.messages?.[0]?.id;
    if (!providerMessageId) throw new ErrorHandler(502, 'WhatsApp provider returned no message id');
    await WhatsAppMessage.updateOne({ _id: message._id, status: 'sending' }, { $set: { status: 'sent', providerMessageId } });
    await WhatsAppConversation.updateOne({ _id: conversation._id, workspaceId }, { $set: { lastMessageAt: new Date(), lastMessagePreview: preview } });
    return data;
  } catch (error) {
    await WhatsAppMessage.updateOne({ _id: message._id, status: 'sending' }, { $set: { status: 'retryable', error: error.message || 'Product message outcome is unknown' } });
    throw error;
  }
};
export const sendProduct = ErrorWrapper(async (req, res) => { const catalogId = String(req.body?.catalogId || ''); const productRetailerId = String(req.body?.productRetailerId || ''); if (!catalogId || !productRetailerId) throw new ErrorHandler(400, 'to, catalogId, and productRetailerId are required'); const data = await sendInteractive(req, { type: 'interactive', interactive: { type: 'product', ...(req.body.body ? { body: { text: String(req.body.body) } } : {}), ...(req.body.footer ? { footer: { text: String(req.body.footer) } } : {}), action: { catalog_id: catalogId, product_retailer_id: productRetailerId } } }); res.json({ success: true, data }); });
export const sendProductList = ErrorWrapper(async (req, res) => { const catalogId = String(req.body?.catalogId || ''); if (!catalogId || !Array.isArray(req.body?.sections) || !req.body.sections.length) throw new ErrorHandler(400, 'to, catalogId, and sections are required'); const data = await sendInteractive(req, { type: 'interactive', interactive: { type: 'product_list', ...(req.body.header ? { header: { type: 'text', text: String(req.body.header) } } : {}), body: { text: String(req.body.body || 'Check out our products') }, ...(req.body.footer ? { footer: { text: String(req.body.footer) } } : {}), action: { catalog_id: catalogId, sections: req.body.sections } } }); res.json({ success: true, data }); });
export const createProduct = ErrorWrapper(async (req, res) => { const connection = await connectionFor(req); const required = ['catalogId', 'name', 'image_url', 'price', 'currency', 'retailer_id']; if (required.some((key) => !String(req.body?.[key] || '').trim())) throw new ErrorHandler(400, 'catalogId, name, image_url, price, currency, and retailer_id are required'); const { catalogId, name, description, image_url, price, currency, retailer_id, url, brand, availability = 'in stock', condition = 'new' } = req.body; const data = await graph(connection, `${catalogId}/products`, { method: 'POST', body: JSON.stringify({ name, description, image_url, price, currency, retailer_id, url, brand, availability, condition }) }); res.json({ success: true, data }); });
export const deleteProduct = ErrorWrapper(async (req, res) => { const connection = await connectionFor(req); if (!req.params.productId) throw new ErrorHandler(400, 'productId is required'); const data = await graph(connection, req.params.productId, { method: 'DELETE' }); res.json({ success: true, data }); });
