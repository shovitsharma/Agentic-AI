import express from 'express';
import verifyJWT from '../middleware/verifyJWT.js';
import { listHolidays, addHoliday, removeHoliday } from '../controllers/holidayController.js';

const router = express.Router();

router.use(verifyJWT);

router.get('/', listHolidays);
router.post('/', addHoliday);
router.delete('/:id', removeHoliday);

export default router;
