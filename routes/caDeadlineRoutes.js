import express from 'express';
const router = express.Router();

router.get('/', (req, res) => {
  res.json({ message: 'CA Deadline routes - under construction' });
});

export default router;
