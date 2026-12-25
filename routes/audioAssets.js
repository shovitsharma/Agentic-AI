import express from 'express';
import multer from 'multer';
import verifyJWT from '../middleware/verifyJWT.js';
import { deleteAudioAsset, listAudioAssets, previewAudioAsset, renameAudioAsset, uploadAudioAsset } from '../controllers/audioAssetController.js';

const allowed = new Set(['audio/mpeg', 'audio/wav', 'audio/x-wav', 'audio/mp4', 'audio/ogg', 'audio/aac', 'audio/x-m4a']);
const upload = multer({
  storage: multer.memoryStorage(), limits: { fileSize: 64 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => cb(allowed.has(file.mimetype) ? null : new Error('Unsupported audio format.'), allowed.has(file.mimetype)),
});
const router = express.Router();
router.use(verifyJWT);
router.post('/', (req, res, next) => upload.single('audio')(req, res, (error) => {
  if (error) return res.status(400).json({ success: false, message: error.message });
  next();
}), uploadAudioAsset);
router.get('/', listAudioAssets);
router.get('/:id/preview', previewAudioAsset);
router.patch('/:id', renameAudioAsset);
router.delete('/:id', deleteAudioAsset);
export default router;
