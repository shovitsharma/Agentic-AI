import express from 'express';
const router = express.Router();
import verifyJWT from '../middleware/verifyJWT.js';
import {
    createAssistant,
    getAllAssistants,
    getAssistant,
    updateAssistant,
    deleteAssistant
} from '../controllers/assistantController.js';

router.use(verifyJWT);

router.post('/createAssistant', createAssistant);
router.get('/getAllAssistants', getAllAssistants);
router.get('/getAssistant/:id', getAssistant);
router.patch('/updateAssistant/:id', updateAssistant);
router.delete('/deleteAssistant/:id', deleteAssistant);

export default router;