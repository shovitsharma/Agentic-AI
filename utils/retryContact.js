// Contact documents require a campaign id; building the retry row here keeps
// that contract in one place and covered by the retry regression test.
export const buildRetryContactPayload = ({
  batchCallId,
  campaignId,
  owner,
  agentId,
  phoneNumber,
  dynamicData,
  scheduledDateTime,
  sourceFile,
  rowIndex,
}) => ({
  batchCallId,
  campaignId: String(campaignId),
  owner,
  agentId,
  phoneNumber,
  dynamicData,
  scheduledDateTime,
  status: 'pending',
  sourceFile: sourceFile || '',
  rowIndex: rowIndex || 0,
});
