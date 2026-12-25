import {
    getQueryFilters as getQueryFiltersService,
    getAllQueriesWithFilters as getAllQueriesWithFiltersService,
    executeQuery as executeQueryService,
    getDataSources as getDataSourcesService,
    getDashboardDetails as getDashboardDetailsService,
    createDashboardDetails as createDashboardDetailsService
} from '../services/redashService.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import fetch from 'node-fetch';


const getQueryFilters = async (req, res, next) => {
    try {
        const { queryIds } = req.body;
        
        if (!queryIds || !Array.isArray(queryIds)) {
            throw new ErrorHandler(400, 'Valid query ID is required');
        }
        
        const queryData = await getQueryFiltersService(queryIds);
        
        res.status(200).json({
            success: true,
            message: 'Query filters retrieved successfully',
            data: queryData
        });
    } catch (error) {
        next(error);
    }
};

const getAllQueriesWithFilters = async (req, res, next) => {
    try {
        const { page = 1, pageSize = 25 } = req.query;
        
        const pageNum = parseInt(page);
        const pageSizeNum = parseInt(pageSize);
        
        if (pageNum < 1 || pageSizeNum < 1 || pageSizeNum > 100) {
            throw new ErrorHandler(400, 'Invalid pagination parameters. Page must be >= 1 and pageSize must be between 1 and 100');
        }
        
        const result = await getAllQueriesWithFiltersService(pageNum, pageSizeNum);
        
        res.status(200).json({
            success: true,
            message: 'Queries retrieved successfully',
            data: result.queries,
            pagination: result.pagination
        });
    } catch (error) {
        next(error);
    }
};

const executeQuery = async (req, res, next) => {
    try {
        const { queryId } = req.params;
        const { parameters = {} } = req.body;
        
        if (!queryId || isNaN(queryId)) {
            throw new ErrorHandler(400, 'Valid query ID is required');
        }
        
        if (typeof parameters !== 'object' || Array.isArray(parameters)) {
            throw new ErrorHandler(400, 'Parameters must be an object');
        }
        
        const result = await executeQueryService(parseInt(queryId), parameters);

        const transformedData = result.data.map(item => Object.values(item)[0]);
        
        res.status(200).json({
            success: true,
            message: 'Query executed successfully',
            data: transformedData 
        });
    } catch (error) {
        next(error);
    }
};

const getDirectDownloadUrl = async (req, res, next) => {
    try {
        const { queryId } = req.params;
        const { parameters = {}, format = 'xlsx' } = req.body;

        if (!queryId || isNaN(queryId)) {
            throw new ErrorHandler(400, 'Valid query ID is required');
        }
        
        if (!['xlsx', 'csv'].includes(format)) {
            throw new ErrorHandler(400, 'Invalid format specified. Must be "xlsx" or "csv".');
        }

        const result = await executeQueryService(parseInt(queryId), parameters);

        if (!result || !result.query_result_id) {
            throw new ErrorHandler(404, "Could not retrieve a result ID for the query.");
        }

        const baseRedashUrl = process.env.REDASH_BASE_URL || 'http://localhost:5000';
        const apiKey = process.env.REDASH_API_KEY;

        const downloadUrl = `${baseRedashUrl}/api/query_results/${result.query_result_id}.${format}?api_key=${apiKey}`;

        res.status(200).json({
            success: true,
            message: 'Download URL generated successfully.',
            data: {
                url: downloadUrl
            }
        });

    } catch (error) {
        next(error);
    }
};

const getDataSources = async (req, res, next) => {
    try {
        const dataSources = await getDataSourcesService();
        
        res.status(200).json({
            success: true,
            message: 'Data sources retrieved successfully',
            data: dataSources
        });
    } catch (error) {
        next(error);
    }
};

const createDashboardDetails = async (req, res, next) => {
    try {
        const { dashboardSlug, dashboardName, queries, type } = req.body;
        const userId = req.user._id;
        if (!dashboardSlug || !dashboardName || !type) {
            throw new ErrorHandler(400, 'Dashboard slug, name and type are required');
        }
        if (!Array.isArray(queries)) {
            throw new ErrorHandler(400, 'Queries must be an array');
        }
        if (queries.length > 0) {
            queries.forEach(query => {
                if (!query.queryId || !query.queryName) {
                    throw new ErrorHandler(400, 'Each query must have a queryId and queryName');
                }
            });
        }

        const dashboardData = {
            dashboardSlug,
            dashboardName,
            queries: queries || [],
            type,
            owner: userId
        };
        const { newDashboard, existingDashboard } = await createDashboardDetailsService(dashboardData);
        res.status(201).json({
            success: true,
            message: existingDashboard ? 'Dashboard updated successfully' : 'Dashboard created successfully',
        });
    } catch (error) {
        next(error);
    }
};

const getDashboardDetails = async (req, res, next) => {
    try {
        const { type } = req.params;
        const userId = req.user._id;
        if (!type) {
            throw new ErrorHandler(400, 'Dashboard type is required');
        }

        const dashboardData = await getDashboardDetailsService(type, userId);
        res.status(200).json({
            success: true,
            data: dashboardData
        });
    } catch (error) {
        next(error);
    }
};

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function pollJobStatus(jobId, redashDomain, userApiKey) {
    const maxAttempts = 20;
    const pollInterval = 3000;
    const jobUrl = `${redashDomain}/api/jobs/${jobId}`;
    const headers = { 'Authorization': `Key ${userApiKey}` };

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const response = await fetch(jobUrl, { headers });
        if (!response.ok) {
            const errorBody = await response.text();
            throw new Error(`Failed to poll job status for job ID: ${jobId}. Status: ${response.status}. Response: ${errorBody}`);
        }

        const result = await response.json();
        const jobStatus = result.job.status;

        if (jobStatus === 3) {
            return result.job;
        }

        if (jobStatus === 4) {
            throw new Error(`Redash job ${jobId} failed: ${result.job.error}`);
        }
        
        await delay(pollInterval);
    }

    throw new Error(`Job ${jobId} timed out after ${maxAttempts * pollInterval / 1000} seconds.`);
}

const refreshDashboardBySlug = async (req, res, next) => {
    try {
        const { slug, parameters: overrideParams = {} } = req.body;

        if (!slug) {
            return res.status(400).json({ success: false, message: 'Dashboard slug is required.' });
        }

        const redashDomain = process.env.REDASH_BASE_URL;
        const userApiKey = process.env.REDASH_API_KEY;
        const headers = { 'Authorization': `Key ${userApiKey}` };

        if (!redashDomain || !userApiKey) {
            throw new Error('REDASH_BASE_URL and REDASH_API_KEY must be set in environment variables.');
        }

        const dashUrl = `${redashDomain}/api/dashboards/${slug}`;
        const dashResponse = await fetch(dashUrl, { headers });
        if (!dashResponse.ok) {
            throw new Error(`Failed to fetch dashboard details for slug: ${slug}. Status: ${dashResponse.status}`);
        }
        const dashboard = await dashResponse.json();

        const vizWidgets = dashboard.widgets.filter(w => w.visualization && w.visualization.query);
        const queryIds = [...new Set(vizWidgets.map(w => w.visualization.query.id))];

        const queryDetailsPromises = queryIds.map(id => fetch(`${redashDomain}/api/queries/${id}`, { headers }).then(res => res.json()));
        const queries = await Promise.all(queryDetailsPromises);

        const executionPromises = queries.map(async (query) => {
            const params = {};
            const queryParameters = query.options.parameters || [];

            queryParameters.forEach(p => {
                if (overrideParams[p.name]) {
                    params[p.name] = overrideParams[p.name];
                } else if (p.type.startsWith('date')) {
                    const now = new Date();
                    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
                    params[p.name] = p.name.toLowerCase().includes('from') ? startOfDay.toISOString().slice(0, 19).replace('T', ' ') : now.toISOString().slice(0, 19).replace('T', ' ');
                } else {
                    params[p.name] = p.value;
                }
            });

            const apiUrl = `${redashDomain}/api/queries/${query.id}/results`;
            const payload = { parameters: params, max_age: 0 };
            
            const response = await fetch(apiUrl, {
                method: 'POST',
                headers: { ...headers, 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });

            if (!response.ok) {
                const errorBody = await response.text();
                throw new Error(`Failed to execute query ID: ${query.id}. Status: ${response.status}. Response: ${errorBody}`);
            }

            const result = await response.json();
            return result.job ? result.job : { id: null, status: 3 };
        });

        const initialResults = await Promise.all(executionPromises);
        const jobsToPoll = initialResults.filter(job => job.id !== null);
        
        if (jobsToPoll.length > 0) {
            const pollPromises = jobsToPoll.map(job => pollJobStatus(job.id, redashDomain, userApiKey));
            await Promise.all(pollPromises);
        }

        res.status(200).json({
            success: true,
            message: `Dashboard '${slug}' has been successfully refreshed.`
        });

    } catch (error) {
        next(error);
    }
};

export {
    getQueryFilters,
    getAllQueriesWithFilters,
    executeQuery,
    getDirectDownloadUrl,
    getDataSources,
    createDashboardDetails,
    getDashboardDetails,
    refreshDashboardBySlug
};