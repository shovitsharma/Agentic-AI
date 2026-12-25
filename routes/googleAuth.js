import express from 'express';
import passport from 'passport';
import { getCookieOptions } from '../config/constants.js';
import { isGoogleAuthConfigured } from '../config/passport.js';

const router = express.Router();

const requireGoogleConfig = (req, res, next) => {
    if (isGoogleAuthConfigured) return next();
    res.status(404).json({
        success: false,
        message: 'Google sign-in is not configured.',
        requestId: req.id
    });
};

router.get('/google', requireGoogleConfig,
    passport.authenticate('google', {
        scope: ['profile', 'email'],
        prompt: 'select_account'
    })
);

router.get('/google/callback', requireGoogleConfig,
    passport.authenticate('google', { 
        session: false,
        failureRedirect: `${process.env.FRONTEND_URL}/login?error=auth_failed`
    }),
    async (req, res) => {
        try {
            const user = req.user;
            const accessToken = user.generateAccessToken();
            const refreshToken = user.generateRefreshToken();

            user.refreshToken = refreshToken;
            await user.save();

            res.cookie('AccessToken', accessToken, getCookieOptions());
            res.cookie('RefreshToken', refreshToken, getCookieOptions());

            res.redirect(`${process.env.FRONTEND_URL}/dashboard`);
        } catch (error) {
            console.error('Google auth error:', error);
            res.redirect(`${process.env.FRONTEND_URL}/login?error=internal_error`);
        }
    }
);

export default router;