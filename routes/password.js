import express from 'express';
import { resendOtp, forgotPassword, resetPassword,updatePassword  } from '../controllers/passwordController.js';
import verifyJWT from '../middleware/verifyJWT.js';

const router = express.Router();

router.post('/update-password', verifyJWT, updatePassword); 
router.post('/resend-otp', resendOtp);
router.post('/forgot-password', forgotPassword);
router.post('/reset-password/:token', resetPassword);
export default router;


