import jwt from 'jsonwebtoken';
import dotenv from 'dotenv';

dotenv.config();

const generateToken = (userId, roomId = null) => {
    const apiKey = process.env.LIVEKIT_API_KEY;
    const apiSecret = process.env.LIVEKIT_API_SECRET;
    const tokenExpiry = parseInt(process.env.LIVEKIT_TOKEN_EXPIRY) || 3600;

    if (!apiKey || !apiSecret) {
        throw new Error('LiveKit credentials not found');
    }

    const now = Math.floor(Date.now() / 1000);

    const payload = {
        iss: apiKey,
        sub: userId,
        nbf: now,
        exp: now + tokenExpiry,
        video: {
            roomCreate: true,
            roomJoin: true,
            room: roomId
        }
    };

    return jwt.sign(payload, apiSecret, { algorithm: 'HS256' });
};

export default generateToken;