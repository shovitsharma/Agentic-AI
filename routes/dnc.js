import express from 'express';
import verifyJWT from '../middleware/verifyJWT.js';
import { listDnc, addDnc, bulkAddDnc, removeDnc } from '../controllers/dncController.js';

const router = express.Router();

router.use(verifyJWT);

router.get('/', listDnc);
router.post('/', addDnc);
router.post('/bulk', bulkAddDnc);
router.delete('/:id', removeDnc);

export default router;
