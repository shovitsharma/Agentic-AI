import VectorStore from '../models/VectorStore.js';
import axios from 'axios';
import mongoose from 'mongoose';
import Config from '../models/ProviderConfig.js';
import providerConfigController from './providerConfigController.js';
import { agentServiceUrl } from '../config/agentService.js';

const createVectorStore = async (req, res) => {
  const { name, provider, model_name, knowledgeBase_id } = req.body;

  if (!name || !provider || !model_name) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  if (knowledgeBase_id && !mongoose.Types.ObjectId.isValid(knowledgeBase_id)) {
    return res.status(400).json({ error: 'Invalid knowledgeBase_id' });
  }

  const config = await Config.findOne({ owner: req.user._id });
  if (!config) {
    return res.status(404).json({ error: 'Provider config not found' });
  }

  const llmProvider = config.llms.find(llm => llm.provider === provider);
  if (!llmProvider) {
    return res.status(404).json({ error: `LLM provider ${provider} not found` });
  }

  try {
    const doc = await VectorStore.create({
      owner: req.user._id,
      name: name.trim(),
      provider: provider.trim(),
      model_name: model_name.trim(),
      api_key: llmProvider.api_key,
      knowledgeBase_id
    });

    const svcUrl = agentServiceUrl();
    await axios.post(`${svcUrl}/vector_stores/${doc._id}/vectorize`, { api_key: llmProvider.api_key });

    const data = doc.toObject();
    delete data.api_key;
    res.status(201).json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};

const updateVectorStore = async (req, res) => {
  try {
    const { _id, name, provider, model_name, api_key, knowledgeBase_id } = req.body;

    if (!_id || !mongoose.Types.ObjectId.isValid(_id)) {
      return res.status(400).json({ error: 'Invalid ID' });
    }

    const existing = await VectorStore.findOne({ _id, owner: req.user._id });
    if (!existing) {
      return res.status(404).json({ error: 'Not found' });
    }

    const updates = {};
    if (name) updates.name = name.trim();
    if (provider) updates.provider = provider.trim();
    if (model_name) updates.model_name = model_name.trim();
    if (api_key) updates.api_key = providerConfigController._encryptApiKey(api_key);
    if (knowledgeBase_id) updates.knowledgeBase_id = knowledgeBase_id;

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ error: 'Nothing to update' });
    }

    const updated = await VectorStore.findOneAndUpdate({ _id, owner: req.user._id }, updates, { new: true }).select('-api_key');
    if (!updated) return res.status(404).json({ error: 'Not found' });
    res.json({ ...updated.toObject(), api_key: api_key || providerConfigController._decryptApiKey(existing.api_key) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};



const getAllVectorStores = async (req, res) => {
  try {
    const stores = await VectorStore.find({ owner: req.user._id }).select('-api_key');
    res.json(stores);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};

const getVectorStore = async (req, res) => {
  try {
    const { store_id: id } = req.params;
    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid ID' });
    }

    const store = await VectorStore.findOne({ _id: id, owner: req.user._id }).select('-api_key');
    if (!store) {
      return res.status(404).json({ error: 'Not found' });
    }

    res.json(store);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};

const deleteVectorStore = async (req, res) => {
  try {
    const { store_id: id } = req.params;
    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid ID' });
    }

    const store = await VectorStore.findOne({ _id: id, owner: req.user._id });
    if (!store) {
      return res.status(404).json({ error: 'Not found' });
    }

    const svcUrl = agentServiceUrl();
    await axios.delete(`${svcUrl}/vector_stores/${store.store_id || id}`);
    await VectorStore.deleteOne({ _id: id, owner: req.user._id });

    res.json({ message: 'Deleted' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};



export {
  createVectorStore,
  getAllVectorStores,
  getVectorStore,
  deleteVectorStore,
  updateVectorStore
};