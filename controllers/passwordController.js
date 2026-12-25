import User from '../models/User.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import crypto from 'crypto';
import { OtpMailer, passwordResetMailer } from '../config/sendEmail.js';
import bcrypt from 'bcryptjs';
import { deleteCached } from '../config/cached.js';


const otpStore = new Map();
const resetTokenStore = new Map();


export const resendOtp = async (req, res, next) => {
  try {
    const user = await User.findById(req.body.ticket);
    if (!user) throw new ErrorHandler(404, 'User not found');

    const otp = Math.floor(100000 + Math.random() * 900000);
    await OtpMailer(user.email, otp);
    otpStore.set(user._id.toString(), { token: otp, expires: Date.now() + 60000 });

    res.json({ success: true, message: 'OTP sent. Check your email.' });
  } catch (err) {
    next(err);
  }
};

export const forgotPassword = async (req, res, next) => {
  try {
    const email = req.body.email?.trim();
    if (!email) throw new ErrorHandler(400, 'Email required');

    const user = await User.findOne({ email });
    if (!user) throw new ErrorHandler(404, 'No user found with this email');

    const rawToken = crypto.randomBytes(32).toString('hex');
    resetTokenStore.set(rawToken, { userId: user._id, expires: Date.now() + 600000 });
    await passwordResetMailer(email, `${process.env.FRONTEND_URL}/reset-password/${rawToken}`);

    res.json({ success: true, message: 'Reset link sent.' });
  } catch (err) {
    next(err);
  }
};

export const resetPassword = async (req, res, next) => {
  const { token } = req.params;
  const { password } = req.body;
  try {
    if (!password || password.length < 8) throw new ErrorHandler(400, 'Password must be at least 8 characters');

    const tok = resetTokenStore.get(token);
    if (!tok || tok.expires < Date.now()) throw new ErrorHandler(400, 'Token expired or invalid');

    const user = await User.findById(tok.userId);
    if (!user) throw new ErrorHandler(404, 'User not found');

    user.password = password;
    await user.save();
    resetTokenStore.delete(token);

    return res.status(200).json({ success: true, message: 'Password updated successfully' });
  } catch (err) {
    next(err);
  }
};

export const updatePassword = async (req, res, next) => {
  const { currentPassword, newPassword } = req.body;
  try {
    if (!currentPassword || !newPassword) {
      throw new ErrorHandler(400, 'Both currentPassword and newPassword are required');
    }
    if (newPassword.length < 8) {
      throw new ErrorHandler(400, 'New password must be at least 8 characters');
    }

    const userDoc = await User.findById(req.user._id).select('+password');
    if (!userDoc) throw new ErrorHandler(404, 'User not found');

    // During impersonation, the operator confirms their own password. The
    // customer's password is never requested or exposed to support staff.
    const proofUser = req.impersonation
      ? await User.findById(req.actor._id).select('+password')
      : userDoc;
    const match = proofUser?.password && await bcrypt.compare(currentPassword, proofUser.password);
    if (!match) {
      throw new ErrorHandler(400, 'Current password is incorrect');
    }

    userDoc.password = newPassword;
    if (req.impersonation) userDoc.refreshToken = undefined;
    await userDoc.save();
    await deleteCached(`user:${userDoc._id}`);

    return res.status(200).json({ success: true, message: 'Password updated successfully' });
  } catch (err) {
    next(err);
  }
};
