export const deliverCaEmailFallback = async ({
  workflow,
  client,
  action,
  key,
  result,
  hasDelivery,
  recordDelivery,
  sendEmail,
  logDelivery,
}) => {
  if (!client.email) {
    result.emailFallbackFailed += 1;
    return false;
  }
  if (await hasDelivery(key)) {
    result.duplicates += 1;
    return true;
  }
  const delivery = await sendEmail({
    to: client.email,
    subject: action.title || `WhatsApp follow-up: ${workflow.name}`,
    text: String(action.message || '').trim().replaceAll('{client}', String(client.name || 'This client')) || `${client.name || 'This client'} still has documents pending.`,
  });
  if (!delivery?.sent) {
    result.emailFallbackFailed += 1;
    return false;
  }
  await recordDelivery(key);
  await logDelivery(`WhatsApp unavailable; email fallback sent to ${client.email}`);
  result.emailsSent += 1;
  result.emailFallbacks += 1;
  return true;
};
