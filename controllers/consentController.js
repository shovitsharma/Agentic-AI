import ConsentRecord from '../models/ConsentRecord.js';
import ErrorWrapper from '../errors/ErrorWrapper.js';

export const TERMS_POLICY = 'Terms of Service & Privacy Policy';
export const TERMS_VERSION = '2026-07-25';

export const recordConsent = async (ownerId, { policy = TERMS_POLICY, version = TERMS_VERSION } = {}) => {
    await ConsentRecord.create({ owner: ownerId, policy, version, acceptedAt: new Date() });
};

export const listConsents = ErrorWrapper(async (req, res) => {
    const records = await ConsentRecord.find({ owner: req.user._id })
        .sort({ acceptedAt: -1 })
        .lean();
    res.status(200).json({ success: true, data: records });
});
