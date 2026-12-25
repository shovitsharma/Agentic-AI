import { currentRequestId } from '../utils/logger.js';

/**
 * Legacy voice/WhatsApp product routes are disabled unless
 * LEGACY_ROUTES_ENABLED=true. Returning 404 keeps them off the product surface
 * without leaking whether they ever existed.
 */
export const legacyRouteDisabled = (req, res) => {
  res.status(404).json({
    success: false,
    message: 'Not found.',
    requestId: currentRequestId(),
  });
};

export default legacyRouteDisabled;
