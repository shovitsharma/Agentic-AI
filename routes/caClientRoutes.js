import express from 'express';
import * as caClientController from '../controllers/caClientController.js';

const router = express.Router();

// Client CRUD
router.get('/', caClientController.getClients);
router.get('/:id', caClientController.getClient);
router.post('/', caClientController.createClient);
router.patch('/:id', caClientController.updateClient);
router.delete('/:id', caClientController.deleteClient);

export default router;
