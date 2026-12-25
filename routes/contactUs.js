import express from 'express';
import { sendEmailToTeam } from '../config/sendEmail.js';

const router = express.Router();

router.post('/', async (req, res) => {
  const { fullName, email, phone, company, message } = req.body;

  if (!fullName || !email || !message) {
    return res.status(400).json({ message: 'Full Name, Email and Message are required.' });
  }

  try {
    await sendEmailToTeam({ fullName, email, phone, company, message });
    return res.status(200).json({ message: 'Message sent successfully! Our team will get back to you in a few hours' });
  } catch (err) {
    console.error('Email error:', err);
    return res.status(500).json({ message: 'Failed to send message.' });
  }
});

export default router;
