import express from 'express';
import verifyJWT from '../middleware/verifyJWT.js';
import {
    createVectorStore,
    getAllVectorStores,
    getVectorStore,
    deleteVectorStore,
    updateVectorStore
} from '../controllers/vectorStoreController.js';

const router = express.Router();
router.use(verifyJWT);

router.post('/create', verifyJWT, createVectorStore);
router.get('/all', verifyJWT, getAllVectorStores);
router.get('/:store_id', getVectorStore);
router.post('/update', updateVectorStore);
router.delete('/:store_id', deleteVectorStore);

export default router;
