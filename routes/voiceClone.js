import express from 'express';
import multer from 'multer';
import verifyJWT from '../middleware/verifyJWT.js';
import { cloneVoice, listVoices, deleteVoice } from '../controllers/voiceCloneController.js';

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 20 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        if (/^audio\//.test(file.mimetype)) return cb(null, true);
        cb(new Error('Only audio files are allowed'));
    }
});

const router = express.Router();
router.use(verifyJWT);

router.post('/clone', upload.single('file'), cloneVoice);
router.get('/list', listVoices);
router.delete('/:voiceId', deleteVoice);

export default router;
