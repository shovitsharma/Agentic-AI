import mongoose from 'mongoose';
import { ValidationError, NotFoundError, ErrorHandler } from '../errors/ErrorHandler.js';
import Assistant from '../models/Assistant.js';
import axios from 'axios';
import { agentServiceUrl } from '../config/agentService.js';
import { getCached, setCached } from '../config/cached.js';

const createAssistant = async (req, res, next) => {
    try {
        const { name, instructions, config } = req.body;

        if (!name || !instructions || !config || !config.STT || !config.TTS || !config.LLM) {
            throw new ValidationError('Name, instructions, and full config (STT, TTS, LLM) are required');
        }

        const pythonServiceUrl = agentServiceUrl();
        let vectorStoreIds = [];

        try {
            const response = await axios.get(`${pythonServiceUrl}/vector_stores`);
            if (response.data && Array.isArray(response.data)) {
                vectorStoreIds = response.data.map(store => store.id);
            }
        } catch (err) {
            console.error('Vector store fetch error:', err.message);
        }

        const assistant = new Assistant({
            name,
            instructions,
            owner: req.user._id,
            config: {
                STT: { ...config.STT, id: new mongoose.Types.ObjectId() },
                TTS: { ...config.TTS, id: new mongoose.Types.ObjectId() },
                LLM: { ...config.LLM, id: new mongoose.Types.ObjectId() }
            }
        });

        await assistant.save();

        try {
            const agentPayload = {
                agent_id: assistant._id.toString(),
                name: assistant.name,
                instructions,
                vector_store_ids: vectorStoreIds,
                LLM: {
                    provider: config.LLM.provider,
                    api_key: config.LLM.api_key,
                    model_name: config.LLM.model_name
                },
                STT: {
                    provider: config.STT.provider,
                    api_key: config.STT.api_key,
                    model_name: config.STT.model_name || 'default-stt-model'
                },
                TTS: {
                    provider: config.TTS.provider,
                    api_key: config.TTS.api_key,
                    voice_id: config.TTS.voice_id,
                    model_name: config.TTS.model_name || 'default-tts-model'
                }
            };

            const agentRes = await axios.post(`${pythonServiceUrl}/agents`, agentPayload, {
                headers: { 'Content-Type': 'application/json' }
            });

            res.status(201).json({ success: true, data: { assistant, agent: agentRes.data, usedVectorStores: vectorStoreIds } });
        } catch (err) {
            console.error('Agent creation error:', err.message);
            res.status(201).json({ success: true, message: 'Assistant created, agent failed', data: assistant, agentError: err.response?.data || err.message });
        }
    } catch (error) {
        next(error);
    }
};

const getAllAssistants = async (req, res, next) => {
    try {
        const assistants = await Assistant.find({ owner: req.user._id })
            .populate('config.STT.id config.TTS.id config.LLM.id')
            .sort({ createdAt: -1 });

        res.status(200).json({
            success: true,
            count: assistants.length,
            assistants
        });
    } catch (error) {
        next(error);
    }
};

export const getAssistant = async (req, res, next) => {
    try {
        const cacheKey = `assistant:${req.user._id}:${req.params.id}`;

        let assistant = await getCached(cacheKey);
        if (assistant && String(assistant.owner) !== String(req.user._id)) {
          assistant = null;
        }
        if (!assistant) {
            assistant = await Assistant.findOne({
                _id: req.params.id,
                owner: req.user._id
            }).populate('config.STT.id config.TTS.id config.LLM.id');

            if (!assistant) {
                throw new ErrorHandler(404, 'Assistant not found');
            }

            // Cache for 10 minutes
            await setCached(cacheKey, assistant, 600);
        }

        res.status(200).json({
            success: true,
            assistant
        });
    } catch (error) {
        next(error);
    }
};

const updateAssistant = async (req, res, next) => {
    const updates = Object.keys(req.body);
    const allowedUpdates = ['name', 'isSelected', 'config'];
    const isValid = updates.every(update => allowedUpdates.includes(update));

    if (!isValid) {
        return next(new ValidationError('Invalid update fields provided'));
    }

    try {
        const assistant = await Assistant.findOne({
            _id: req.params.id,
            owner: req.user._id
        });

        if (!assistant) {
            throw new NotFoundError('Assistant not found');
        }

        if (req.body.config) {
            const { STT, TTS, LLM } = req.body.config;
            if (!STT || !TTS || !LLM) {
                throw new ValidationError('Updated config must include STT, TTS, and LLM');
            }

            req.body.config = {
                STT: { ...STT, id: new mongoose.Types.ObjectId() },
                TTS: { ...TTS, id: new mongoose.Types.ObjectId() },
                LLM: { ...LLM, id: new mongoose.Types.ObjectId() }
            };
        }

        updates.forEach(field => assistant[field] = req.body[field]);
        await assistant.save();

        res.status(200).json({
            success: true,
            message: 'Assistant updated successfully',
            assistant
        });
    } catch (error) {
        next(error);
    }
};

const deleteAssistant = async (req, res, next) => {
    try {
        const assistant = await Assistant.findOneAndDelete({
            _id: req.params.id,
            owner: req.user._id
        });

        if (!assistant) {
            throw new NotFoundError('Assistant not found');
        }

        res.status(200).json({
            success: true,
            message: 'Assistant deleted successfully'
        });
    } catch (error) {
        next(error);
    }
};

export {
    createAssistant,
    getAllAssistants,
    deleteAssistant,
    updateAssistant
};
