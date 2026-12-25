import axios from 'axios';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import Redash from '../models/Redash.js';
import e from 'express';

const baseURL = process.env.REDASH_BASE_URL || 'http://localhost:5000';
const apiKey = process.env.REDASH_API_KEY;

if (!apiKey) {
    console.warn('REDASH_API_KEY not found');
}

const axiosInstance = axios.create({
    baseURL,
    headers: {
        'Authorization': `Key ${apiKey}`,
        'Content-Type': 'application/json'
    }
});

const getJobResult = async (jobId) => {
    const maxRetries = 15;
    const retryDelay = 2000;

    for (let i = 0; i < maxRetries; i++) {
        try {
            const jobResponse = await axiosInstance.get(`/api/jobs/${jobId}`);
            const job = jobResponse.data.job;

            if (job.status === 3) {
                const resultResponse = await axiosInstance.get(`/api/query_results/${job.query_result_id}`);
                return resultResponse.data.query_result;
            }

            if (job.status === 4) {
                throw new ErrorHandler(500, job.error || 'Query execution failed');
            }

            await new Promise(resolve => setTimeout(resolve, retryDelay));
        } catch (error) {
            if (error instanceof ErrorHandler) throw error;
            throw new ErrorHandler(500, `Error polling job: ${error.message}`);
        }
    }

    throw new ErrorHandler(504, 'Query timed out after 30 seconds');
};

const executeQuery = async (queryId, parameters = {}) => {
    try {
        const response = await axiosInstance.post(`/api/queries/${queryId}/results`, {
            parameters,
            max_age: 0
        });

        if (response.data.query_result) {
            const queryResult = response.data.query_result;
            return {
                queryId,
                status: 'success',
                query_result_id: queryResult.id,
                data: queryResult.data.rows,
                columns: queryResult.data.columns,
                retrievedAt: queryResult.retrieved_at
            };
        }

        if (response.data.job) {
            const jobResult = await getJobResult(response.data.job.id);
            return {
                queryId,
                jobId: response.data.job.id,
                status: 'success',
                query_result_id: jobResult.id,
                data: jobResult.data.rows,
                columns: jobResult.data.columns,
                retrievedAt: jobResult.retrieved_at
            };
        }

        throw new ErrorHandler(500, 'Unexpected response from Redash');
    } catch (error) {
        if (error instanceof ErrorHandler) throw error;

        if (error.response) {
            throw new ErrorHandler(error.response.status, error.response.data?.message || 'Redash error');
        }

        throw new ErrorHandler(500, `Query failed: ${error.message}`);
    }
};


const getQueryFilters = async (queryIds) => {
    try {
        if (!queryIds) {
            throw new ErrorHandler(400, 'Query IDs are required');
        }

        const responses = await Promise.all(
            queryIds.map(queryId =>
                axiosInstance.get(`/api/queries/${parseInt(queryId)}`)
            )
        );
        const queriesData = responses.map(res => res.data);

        if (!queriesData) {
            throw new ErrorHandler(404, 'Query not found');
        }

        const parameters = queriesData.map(query => extractParametersFromQuery(query));

        return Array.from(
            new Map(parameters.map(obj => [obj.name, obj])).values()
        )[0];
    } catch (error) {
        if (error instanceof ErrorHandler) throw error;

        if (error.response) {
            throw new ErrorHandler(error.response.status, error.response.data?.message || 'Redash error');
        }

        throw new ErrorHandler(500, `Redash error: ${error.message}`);
    }
};

/**
 * Get all queries with their filters
 * @param {number} page - Page number for pagination
 * @param {number} pageSize - Number of queries per page
 * @returns {Promise<Object>} List of queries with their parameters
 */
const getAllQueriesWithFilters = async (page = 1, pageSize = 25) => {
    try {
        const response = await axiosInstance.get('/api/queries', {
            params: {
                page: page,
                page_size: pageSize
            }
        });
        
        const queries = response.data.results || [];
        
        // Extract parameters for each query
        const queriesWithFilters = queries.map(query => ({
            queryId: query.id,
            name: query.name,
            description: query.description,
            parameters: extractParametersFromQuery(query),
            dataSourceId: query.data_source_id,
            updatedAt: query.updated_at,
            createdAt: query.created_at
        }));
        
        return {
            queries: queriesWithFilters,
            pagination: {
                page: page,
                pageSize: pageSize,
                totalCount: response.data.count || 0,
                totalPages: Math.ceil((response.data.count || 0) / pageSize)
            }
        };
    } catch (error) {
        if (error.response) {
            const status = error.response.status;
            const message = error.response.data?.message || 'Error fetching queries from Redash';
            throw new ErrorHandler(status, message);
        }
        
        throw new ErrorHandler(500, `Failed to connect to Redash: ${error.message}`);
    }
};


/**
 * Extract parameters from query text
 * @param {Object} query - Query object from Redash
 * @returns {Array} Array of parameter objects
 */
const extractParametersFromQuery = (query) => {
    if (!query.query) return [];
    
    // Redash uses {{parameter_name}} syntax for parameters
    const parameterRegex = /\{\{([^}]+)\}\}/g;
    const parameters = [];
    const parameterNames = new Set();
    
    let match;
    while ((match = parameterRegex.exec(query.query)) !== null) {
        const paramName = match[1].trim();
        
        // Avoid duplicates
        if (!parameterNames.has(paramName)) {
            parameterNames.add(paramName);
            
            // Try to find parameter definition in query options
            const parameterDef = query.options?.parameters?.find(p => p.name === paramName);
            
            parameters.push({
                name: paramName,
                title: parameterDef?.title || paramName,
                type: parameterDef?.type || 'text',
                value: parameterDef?.value || null,
                enumOptions: parameterDef?.enumOptions || null
            });
        }
    }
    
    return parameters;
};

/**
 * Get data sources from Redash
 * @returns {Promise<Array>} List of data sources
 */
const getDataSources = async () => {
    try {
        const response = await axiosInstance.get('/api/data_sources');
        
        return response.data.map(source => ({
            id: source.id,
            name: source.name,
            type: source.type,
            syntax: source.syntax
        }));
    } catch (error) {
        if (error.response) {
            const status = error.response.status;
            const message = error.response.data?.message || 'Error fetching data sources from Redash';
            throw new ErrorHandler(status, message);
        }
        
        throw new ErrorHandler(500, `Failed to fetch data sources: ${error.message}`);
    }
};

const getDashboardDetails = async (type, owner) => {
    try {
        const dashboards = await Redash.findOne({ type, owner });
        return dashboards;
    } catch (error) {
        throw new ErrorHandler(500, `Failed to fetch dashboards from Redash model: ${error.message}`);
    }
}

const createDashboardDetails = async (dashboardData) => {
    try {
        // check type and owner type should be only one if exists update the existing dashboard
        const existingDashboard = await Redash.findOne({
            type: dashboardData.type,
            owner: dashboardData.owner
        });
        if (existingDashboard) {
            existingDashboard.dashboardName = dashboardData.dashboardName;
            existingDashboard.dashboardSlug = dashboardData.dashboardSlug;
            existingDashboard.queries = dashboardData.queries || [];
            await existingDashboard.save();
            return existingDashboard;
        }
        // Create a new dashboard if it doesn't exist
        const newDashboard = new Redash({
            dashboardSlug: dashboardData.dashboardSlug,
            dashboardName: dashboardData.dashboardName,
            queries: dashboardData.queries || [],
            type: dashboardData.type,
            owner: dashboardData.owner
        });
        await newDashboard.save();
        return {newDashboard, existingDashboard: existingDashboard ? true : false};

    } catch (error) {
        throw new ErrorHandler(500, `Failed to create dashboard in Redash model: ${error.message}`);
    }
};

export {
    getQueryFilters,
    getAllQueriesWithFilters,
    executeQuery,
    extractParametersFromQuery,
    getDataSources,
    createDashboardDetails,
    getDashboardDetails
};