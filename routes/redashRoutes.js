import express from 'express';
import {
    getQueryFilters,
    getAllQueriesWithFilters,
    executeQuery,
    getDirectDownloadUrl,
    getDataSources,
    getDashboardDetails,
    createDashboardDetails,
    refreshDashboardBySlug
} from '../controllers/redashController.js';
import verifyJWT from '../middleware/verifyJWT.js';

const router = express.Router();
router.use(verifyJWT);

router.get('/data-sources', getDataSources);
router.get('/queries', getAllQueriesWithFilters);
router.post('/queries/filters', getQueryFilters);
router.post('/dashboard/create', createDashboardDetails);
router.get('/dashboard/:type', getDashboardDetails);
router.post('/queries/:queryId/execute', executeQuery);
router.post('/queries/:queryId/download-url', getDirectDownloadUrl);
router.post('/dashboard/refresh-by-slug', refreshDashboardBySlug);

export default router;