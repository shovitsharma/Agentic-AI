import express from 'express';
import providerConfigController from '../controllers/providerConfigController.js';
import verifyJWT from "../middleware/verifyJWT.js";

const router = express.Router();

router.use(verifyJWT);

router.get('/voices', providerConfigController.getAllVoices);
router.get('/tts/voices', providerConfigController.getTTSProviderVoices);
router.get('/tts/voice-preview', providerConfigController.getTTSVoicePreview);

router.get('/', providerConfigController.getUserProviderConfig);
router.post('/', providerConfigController.createProviderConfig);
router.delete('/', providerConfigController.deleteProviderConfig);

router.get('/defaults', providerConfigController.getWorkspaceDefaults);
router.put('/defaults', providerConfigController.updateWorkspaceDefaults);

router.get('/available/llm', providerConfigController.getAvailableLLMProviders);
router.get('/available/stt', providerConfigController.getAvailableSTTProviders);
router.get('/available/tts', providerConfigController.getAvailableTTSProviders);
router.get('/available/realtimeapi', providerConfigController.getAvailableRealtimeAPIProviders);

router.get('/llm', providerConfigController.getAllLLMProviders);
router.get('/llm/:provider', providerConfigController.getLLMProvider);
router.post('/llm', providerConfigController.createLLMProvider);
router.put('/llm/:provider', providerConfigController.updateLLMProvider);
router.delete('/llm/:provider', providerConfigController.deleteLLMProvider);

router.get('/stt', providerConfigController.getAllSTTProviders);
router.get('/stt/:provider', providerConfigController.getSTTProvider);
router.post('/stt', providerConfigController.createSTTProvider);
router.put('/stt/:provider', providerConfigController.updateSTTProvider);
router.delete('/stt/:provider', providerConfigController.deleteSTTProvider);

router.get('/tts', providerConfigController.getAllTTSProviders);
router.get('/tts/:provider', providerConfigController.getTTSProvider);
router.post('/tts', providerConfigController.createTTSProvider);
router.put('/tts/:provider', providerConfigController.updateTTSProvider);
router.delete('/tts/:provider', providerConfigController.deleteTTSProvider);

router.get('/realtimeapi', providerConfigController.getAllRealtimeAPIProviders);
router.get('/realtimeapi/:provider', providerConfigController.getRealtimeAPIProvider);
router.post('/realtimeapi', providerConfigController.createRealtimeAPIProvider);
router.put('/realtimeapi/:provider', providerConfigController.updateRealtimeAPIProvider);
router.delete('/realtimeapi/:provider', providerConfigController.deleteRealtimeAPIProvider);

export default router;