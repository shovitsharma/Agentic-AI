import { getProposalForResponse, respondToProposal } from '../services/caProposalAcceptance.js';
import { ErrorHandler } from '../errors/ErrorHandler.js';

export const getPublicProposal = async (req, res) => {
  const proposal = await getProposalForResponse(req.params.token);
  if (!proposal) throw new ErrorHandler(404, 'Proposal response link is invalid');
  res.json({ success: true, data: proposal });
};

export const respondPublicProposal = async (req, res) => {
  const result = await respondToProposal({
    token: req.params.token,
    decision: req.body?.decision,
    phone: req.body?.phone,
    ip: req.ip,
    userAgent: req.get('user-agent') || '',
  });
  if (result.error) throw new ErrorHandler(result.status, result.error);
  res.status(result.status).json({ success: true, data: result.data });
};
