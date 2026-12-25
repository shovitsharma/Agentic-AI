import express from 'express';
const router = express.Router();

router.get('/', (req, res) => {
  res.json({ message: 'CA Task routes - under construction' });
});

export default router;
