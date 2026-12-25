import express from 'express';
import { getAllCallLogs, exportUserCallsLogsExcel, exportAllCallLogsExcel, getBatchExportFields, exportBatchCallsExcel, getAnalyticsData, getAllCallLogsCampaign, getAllCallLogsV2, getCallMetadata, getSpecificDayCallLogs, getSpecificDateCallLogs, addCallNote, getAgentStats } from '../controllers/callLogsController.js';
import verifyJWT from '../middleware/verifyJWT.js';


const router = express.Router();
router.use(verifyJWT)

router.get('/v2', getAllCallLogsV2);
router.get('/metadata', getCallMetadata);
router.get('/specific-day', getSpecificDayCallLogs);

router.get('/specific-date', getSpecificDateCallLogs);
router.get('/stats/by-agent', getAgentStats);
router.get('/export/csv', exportUserCallsLogsExcel);

router.post('/export-excel', exportAllCallLogsExcel);
router.get('/batch/:batchId/fields', getBatchExportFields);
router.get('/batch/:batchId/export/xlsx', exportBatchCallsExcel);
router.post('/:id/notes', addCallNote);
router.get('/', getAllCallLogs);
router.get('/dashboard/:timeframe?', getAnalyticsData);
router.get('/:campaignName', getAllCallLogsCampaign);


export default router;
