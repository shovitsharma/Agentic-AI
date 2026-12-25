import express from 'express';
import verifyJWT from '../middleware/verifyJWT.js';
import {
    listCredentials,
    createCredential,
    rotateCredential,
    deleteCredential,
} from '../controllers/credentialController.js';
import ErrorWrapper from '../errors/ErrorWrapper.js';

const router = express.Router();

router.use(verifyJWT);

router.get('/', ErrorWrapper(listCredentials));
router.post('/', ErrorWrapper(createCredential));
router.put('/:id/rotate', ErrorWrapper(rotateCredential));
router.delete('/:id', ErrorWrapper(deleteCredential));

export default router;
