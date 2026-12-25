import express from 'express';
import verifyJWT from '../middleware/verifyJWT.js';
import upload from '../middleware/upload.js';
import {
    createKnowledgeBase,
    getAllKnowledgeBases,
    getKnowledgeBase,
    deleteKnowledgeBase
} from '../controllers/knowledgeBaseController.js';
import ErrorWrapper from '../errors/ErrorWrapper.js';

const router = express.Router();

router.use(verifyJWT);

router.post('/createKnowledgeBase', 
    upload.array('documents', 10),  
    ErrorWrapper(createKnowledgeBase)
);

router.get('/getAllKnowledgeBases', ErrorWrapper(getAllKnowledgeBases));
router.get('/getKnowledgeBase/:id', ErrorWrapper(getKnowledgeBase));
router.delete('/deleteKnowledgeBase/:id', ErrorWrapper(deleteKnowledgeBase));

export default router;