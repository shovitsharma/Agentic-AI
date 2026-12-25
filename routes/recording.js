import express from "express";
import { 
    getRecording, 
    getRecordingByParams, 
    getInboundRecordingByParams,
    generateRecordingUrl, 
    generateInboundRecordingUrl,
    listRecordings, 
    listInboundRecordings,
    checkRecordingExists,
    checkInboundRecordingExists,
    streamGcsRecording
} from "../controllers/recordingController.js";
import verifyJWT from "../middleware/verifyJWT.js";

const router = express.Router();
router.use(verifyJWT);

router.get("/", getRecording);
router.get("/file/:campaign_name/:agent_id/:called_from/:filename", getRecordingByParams);
router.get("/gcs/:room", streamGcsRecording);
router.post("/generate-url", generateRecordingUrl);
router.get("/list/:campaign_name/:agent_id/:called_from", listRecordings);
router.get("/check/:campaign_name/:agent_id/:called_from/:filename", checkRecordingExists);

router.get("/inbound/:called_from/:filename", getInboundRecordingByParams);
router.post("/inbound/generate-url", generateInboundRecordingUrl);
router.get("/inbound/list/:called_from", listInboundRecordings);
router.get("/inbound/check/:called_from/:filename", checkInboundRecordingExists);

export default router;