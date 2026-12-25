import ConfigurationBlueprint from '../models/ConfigurationBlueprint.js';
import { 
    NotFoundError,
    ValidationError,
    ErrorHandler
} from '../errors/ErrorHandler.js';
import axios from 'axios';
import { agentServiceUrl } from '../config/agentService.js';

const postCreateConfigurationBlueprint = async (req, res, next) => {
    try {
        const { name, type, parameters } = req.body;

        if (!name || !type || !parameters) {
            throw new ValidationError('Missing required fields: name, type, or parameters.');
        }

        const configurationBlueprint = await ConfigurationBlueprint.create({
            name,
            type,
            parameters,
            owner: req.user._id
        });

        try {
            const pythonServiceUrl = agentServiceUrl();

            const vectorStoreResponse = await axios.post(
                `${pythonServiceUrl}/vector_stores`,
                {
                    store_id: configurationBlueprint._id.toString(),
                    name: configurationBlueprint.name,
                    provider: parameters.provider || 'openai',
                    api_key: parameters.api_key,
                    model_name: parameters.model_name
                },
                { headers: { 'Content-Type': 'application/json' } }
            );

            res.status(201).json({ success: true, message: 'Blueprint and vector store created', data: { configurationBlueprint, vectorStore: vectorStoreResponse.data } });
        } catch (vectorStoreError) {
            console.error('Failed to create vector store:', vectorStoreError.message);
            res.status(201).json({ success: true, message: 'Blueprint created, vector store failed', data: configurationBlueprint, vectorStoreError: vectorStoreError.response?.data || vectorStoreError.message });
        }
    } catch (error) {
        next(error);
    }
};

const getAllConfigurationBlueprints = async (req, res, next) => {
    try {
        const configurationBlueprints = await ConfigurationBlueprint.find({ owner: req.user._id });

        res.status(200).json({
            success: true,
            data: configurationBlueprints
        });
    } catch (error) {
        next(error);
    }
};

const getConfigurationBlueprint = async (req, res, next) => {
    try {
        const configurationBlueprint = await ConfigurationBlueprint.findOne({
            _id: req.params.id,
            owner: req.user._id
        });

        if (!configurationBlueprint) {
            throw new NotFoundError("Configuration blueprint not found");
        }

        res.status(200).json({
            success: true,
            data: configurationBlueprint
        });
    } catch (error) {
        next(error);
    }
};

const updateConfigurationBlueprint = async (req, res, next) => {
    try {
        const { name, type, parameters } = req.body;

        const configurationBlueprint = await ConfigurationBlueprint.findOneAndUpdate(
            { _id: req.params.id, owner: req.user._id },
            { name, type, parameters },
            { new: true, runValidators: true }
        );

        if (!configurationBlueprint) {
            throw new NotFoundError("Configuration blueprint not found");
        }

        res.status(200).json({
            success: true,
            message: "Configuration blueprint updated successfully",
            data: configurationBlueprint
        });
    } catch (error) {
        next(error);
    }
};

const deleteConfigurationBlueprint = async (req, res, next) => {
    try {
        const configurationBlueprint = await ConfigurationBlueprint.findOneAndDelete({
            _id: req.params.id,
            owner: req.user._id
        });

        if (!configurationBlueprint) {
            throw new NotFoundError("Configuration blueprint not found");
        }

        res.status(200).json({
            success: true,
            message: "Configuration blueprint deleted successfully"
        });
    } catch (error) {
        next(error);
    }
};

const getAllConfigurationNames = async (req, res, next) => {
    try {
        const configurationNames = await ConfigurationBlueprint.find({ owner: req.user._id })
            .select('name')
            .sort({ name: 1 });

        res.status(200).json({
            success: true,
            data: configurationNames
        });
    } catch (error) {
        next(error);
    }
};

export {
    getAllConfigurationBlueprints,
    getAllConfigurationNames,
    getConfigurationBlueprint,
    postCreateConfigurationBlueprint,
    deleteConfigurationBlueprint,
    updateConfigurationBlueprint
};
