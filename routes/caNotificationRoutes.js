import express from 'express';
import * as caNotificationController from '../controllers/caNotificationController.js';

const router = express.Router();

router.get('/', caNotificationController.getNotifications);
router.post('/read', caNotificationController.markNotificationsRead);

export default router;
