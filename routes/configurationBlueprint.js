import express from 'express';
import verifyJWT from '../middleware/verifyJWT.js';
import {
  postCreateConfigurationBlueprint,
  getAllConfigurationBlueprints,
  getConfigurationBlueprint,
  updateConfigurationBlueprint,
  deleteConfigurationBlueprint,
  getAllConfigurationNames
} from '../controllers/configurationBlueprintController.js';

const router = express.Router();
router.use(verifyJWT);

router.post('/createConfigurationBlueprint', postCreateConfigurationBlueprint);
router.get('/getAllConfigurationBlueprints', getAllConfigurationBlueprints);
router.get('/getAllConfigurationNames', getAllConfigurationNames);
router.get('/getConfigurationBlueprint/:id', getConfigurationBlueprint);
router.patch('/updateConfigurationBlueprint/:id', updateConfigurationBlueprint);
router.delete('/deleteConfigurationBlueprint/:id', deleteConfigurationBlueprint);

export default router