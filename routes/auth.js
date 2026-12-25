import express from 'express';
import { register, login, logout, getMe, refreshToken, updateNotificationPrefs, updateBusinessProfile, updatePreferences } from '../controllers/authController.js';
import { signupValidationMiddleware, loginValidationMiddleware } from '../middleware/validation.js';
import verifyJWT from '../middleware/verifyJWT.js';
import protectedRouteLimiter from '../middleware/rateLimiter.js';
import ErrorWrapper from '../errors/ErrorWrapper.js';
import { listTenants, createTenant, deleteTenant, restoreTenant, startImpersonation, stopImpersonation } from '../controllers/impersonationController.js';


const router = express.Router();

router.post('/register', protectedRouteLimiter, signupValidationMiddleware, ErrorWrapper(register));
router.post('/login', protectedRouteLimiter, loginValidationMiddleware, ErrorWrapper(login));
router.post('/refresh-token', protectedRouteLimiter, ErrorWrapper(refreshToken));
router.get('/logout',verifyJWT, ErrorWrapper(logout));
router.get('/me', verifyJWT, ErrorWrapper(getMe));
router.get('/tenants', protectedRouteLimiter, verifyJWT, ErrorWrapper(listTenants));
router.post('/tenants', protectedRouteLimiter, verifyJWT, ErrorWrapper(createTenant));
router.delete('/tenants/:id', protectedRouteLimiter, verifyJWT, ErrorWrapper(deleteTenant));
router.post('/tenants/:id/restore', protectedRouteLimiter, verifyJWT, ErrorWrapper(restoreTenant));
router.post('/impersonation', protectedRouteLimiter, verifyJWT, ErrorWrapper(startImpersonation));
router.delete('/impersonation', protectedRouteLimiter, verifyJWT, ErrorWrapper(stopImpersonation));
router.patch('/me/notifications', verifyJWT, ErrorWrapper(updateNotificationPrefs));
router.patch('/me/profile', verifyJWT, ErrorWrapper(updateBusinessProfile));
router.patch('/me/preferences', verifyJWT, ErrorWrapper(updatePreferences));

export default router;
