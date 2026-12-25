import Credential from '../models/Credential.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';
import ErrorWrapper from '../errors/ErrorWrapper.js';
import { encryptSecret } from '../utils/vaultCrypto.js';

const toPublic = (doc) => ({
    _id: doc._id,
    label: doc.label,
    kind: doc.kind,
    lastRotatedAt: doc.lastRotatedAt,
    createdAt: doc.createdAt,
});

export const listCredentials = ErrorWrapper(async (req, res) => {
    const entries = await Credential.find({ owner: req.user._id })
        .select('label kind lastRotatedAt createdAt')
        .sort({ createdAt: -1 })
        .lean();
    res.status(200).json({ success: true, data: entries });
});

export const createCredential = ErrorWrapper(async (req, res) => {
    const { label, kind, secret } = req.body || {};
    if (!label || !String(label).trim()) throw new ErrorHandler(400, 'label is required');
    if (!secret || !String(secret).trim()) throw new ErrorHandler(400, 'secret is required');
    try {
        const entry = await Credential.create({
            owner: req.user._id,
            label: String(label).trim(),
            kind: kind ? String(kind).trim().slice(0, 40) : 'api-key',
            secret: encryptSecret(String(secret)),
            lastRotatedAt: new Date(),
        });
        res.status(201).json({ success: true, data: toPublic(entry.toObject()) });
    } catch (e) {
        if (e?.code === 11000) throw new ErrorHandler(409, 'A credential with this label already exists. Rotate it instead.');
        throw e;
    }
});

export const rotateCredential = ErrorWrapper(async (req, res) => {
    const { secret } = req.body || {};
    if (!secret || !String(secret).trim()) throw new ErrorHandler(400, 'secret is required');
    const entry = await Credential.findOneAndUpdate(
        { _id: req.params.id, owner: req.user._id },
        { secret: encryptSecret(String(secret)), lastRotatedAt: new Date() },
        { new: true }
    ).select('label kind lastRotatedAt createdAt').lean();
    if (!entry) throw new ErrorHandler(404, 'Credential not found');
    res.status(200).json({ success: true, data: entry });
});

export const deleteCredential = ErrorWrapper(async (req, res) => {
    const entry = await Credential.findOneAndDelete({ _id: req.params.id, owner: req.user._id });
    if (!entry) throw new ErrorHandler(404, 'Credential not found');
    res.status(200).json({ success: true, message: 'Credential deleted' });
});
