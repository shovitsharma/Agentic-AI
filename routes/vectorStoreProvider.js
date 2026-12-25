import express from "express";
const router = express.Router();
import { getAllVectorStoreProviders } from "../controllers/vectorStoreProviderController.js";

router.get("/", getAllVectorStoreProviders);

export default router;