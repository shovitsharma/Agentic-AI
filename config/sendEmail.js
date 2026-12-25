import nodemailer from 'nodemailer';
import dotenv from 'dotenv';

dotenv.config();

const isHostinger = process.env.HOSTINGER_EMAIL && process.env.HOSTINGER_PASS;
const user = isHostinger ? process.env.HOSTINGER_EMAIL : process.env.MAIL_USER;
const pass = isHostinger ? process.env.HOSTINGER_PASS : process.env.MAIL_PASS;

const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST || (isHostinger ? 'smtp.hostinger.com' : 'smtp.gmail.com'),
  port: Number(process.env.SMTP_PORT) || 587,
  secure: false,
  auth: { user, pass },
  debug: process.env.NODE_ENV === 'development',
  connectionTimeout: 10_000,
});

const fromAddress = process.env.FROM_EMAIL || user;



const sendEmailToTeam = async ({ fullName, email, phone, company, message }) => {
  const html = `
    <h2>New Contact Message</h2>
    <p><strong>Name:</strong> ${fullName}</p>
    <p><strong>Email:</strong> ${email}</p>
    ${phone ? `<p><strong>Phone:</strong> ${phone}</p>` : ''}
    ${company ? `<p><strong>Company:</strong> ${company}</p>` : ''}
    <p><strong>Message:</strong></p>
    <p>${message}</p>
  `;

  await transporter.sendMail({
    from: `"AlgoVox Contact" <${fromAddress}>`,
    to: process.env.SUPPORT_EMAIL,
    subject: 'New Contact Form Submission',
    html,
  });
};

const OtpMailer = async (email, otp) => {
  const subject = 'Your OTP Code';
  const text = `Hello,\n\nYour OTP code for verification is: ${otp}\n\nThis OTP is valid for the next 30 seconds.\n\nIf you did not request this, please ignore this email.\n\nBest regards,\nAlgoVox AI Team.`;
  const html = `<p>Hello,</p><p>Your OTP code for verification is: <strong>${otp}</strong></p><p>This OTP is valid for the next 30 seconds.</p><p>If you did not request this, please ignore this email.</p><p>Best regards,<br>AlgoVox AI Team.</p>`;
  await transporter.sendMail({
    from: { name: 'AlgoVox AI', address: fromAddress },
    to: email,
    subject,
    text,
    html,
  });
};

const passwordResetMailer = async (email, link) => {
  const subject = 'Password Reset Request';
  const text = `Hello,\n\nYou have requested to reset your password. Please click the link below to reset your password:\n\n${link}\n\nIf you did not request this, please ignore this email.\n\nBest regards,\nAlgoVox AI Team.`;
  const html = `<p>Hello,</p><p>You have requested to reset your password. Please click the link below to reset your password:</p><p><a href=\"${link}\">Reset Password</a></p><p>If you did not request this, please ignore this email.</p><p>Best regards,<br>AlgoVox AI Team.</p>`;
  await transporter.sendMail({
    from: { name: 'AlgoVox AI', address: fromAddress },
    to: email,
    subject,
    text,
    html,
  });
};
const emailConfigured = () => Boolean(fromAddress && (process.env.SMTP_HOST || process.env.HOSTINGER_EMAIL || process.env.MAIL_USER));

// Generic sender used by CA workflows. Returns a skipped result instead of
// throwing when email is not configured, so a workflow can carry on.
const sendWorkflowEmail = async ({ to, subject, text }) => {
  if (!to) return { skipped: 'no-recipient' };
  if (!emailConfigured()) return { skipped: 'email-not-configured' };
  await transporter.sendMail({
    from: { name: 'Tezcall CA', address: fromAddress },
    to,
    subject: String(subject || 'CA follow-up').slice(0, 160),
    text: String(text || '').slice(0, 5000),
  });
  return { sent: true };
};

const sendCaInvoiceEmail = async ({ to, invoiceNumber, pdf }) => {
  if (!to) return { skipped: 'no-recipient' };
  if (!emailConfigured()) return { skipped: 'email-not-configured' };
  await transporter.sendMail({
    from: { name: 'Tezcall CA', address: fromAddress },
    to,
    subject: `Invoice ${invoiceNumber}`,
    text: `Please find invoice ${invoiceNumber} attached.`,
    attachments: [{ filename: `${String(invoiceNumber).replace(/[^a-zA-Z0-9-]/g, '-')}.pdf`, content: pdf, contentType: 'application/pdf' }],
  });
  return { sent: true };
};

const sendCaProposalEmail = async ({ to, proposalNumber, responseUrl, pdf }) => {
  if (!to) return { skipped: 'no-recipient' };
  if (!emailConfigured()) return { skipped: 'email-not-configured' };
  await transporter.sendMail({
    from: { name: 'Tezcall CA', address: fromAddress },
    to,
    subject: `Service proposal ${proposalNumber}`,
    text: `Please find proposal ${proposalNumber} attached. Review and respond here: ${responseUrl}`,
    attachments: [{ filename: `${String(proposalNumber).replace(/[^a-zA-Z0-9-]/g, '-')}.pdf`, content: pdf, contentType: 'application/pdf' }],
  });
  return { sent: true };
};

const sendCaPortalMagicLink = async ({ to, name, link, expiresMinutes }) => {
  if (!to) return { skipped: 'no-recipient' };
  if (!emailConfigured()) return { skipped: 'email-not-configured' };
  await transporter.sendMail({
    from: { name: 'Tezcall CA', address: fromAddress },
    to,
    subject: 'Your secure CA client portal sign-in link',
    text: `Hello ${String(name || 'there').slice(0, 120)},\n\nUse this secure link to sign in to your CA client portal. It expires in ${expiresMinutes} minutes and can only be used once:\n${link}\n\nIf you did not request this link, you can ignore this email.`,
  });
  return { sent: true };
};

export { sendEmailToTeam, OtpMailer, passwordResetMailer, sendWorkflowEmail, sendCaInvoiceEmail, sendCaProposalEmail, sendCaPortalMagicLink };

  
