const esc = (value) => String(value ?? '').normalize('NFKD').replace(/[^\x20-\x7E]/g, '?').replace(/[()\\]/g, '\\$&').slice(0, 180);
const money = (paise) => `INR ${(Number(paise || 0) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const paragraphLines = (value, width = 88) => String(value || '').split(/\r?\n/).flatMap((paragraph) => {
  const words = paragraph.split(/\s+/).filter(Boolean);
  const rows = [];
  let line = '';
  for (const word of words) {
    if (line && `${line} ${word}`.length > width) { rows.push(line); line = word; }
    else line = line ? `${line} ${word}` : word;
  }
  rows.push(line);
  return rows;
});

const proposalText = (proposal) => [
  'Tezcall CA',
  'SERVICE PROPOSAL',
  `Proposal: ${proposal.proposalNumber}`,
  `Financial year: ${proposal.financialYear}`,
  `Prepared for: ${proposal.recipient?.name || ''}${proposal.recipient?.business ? ` · ${proposal.recipient.business}` : ''}`,
  `Email: ${proposal.recipient?.email || ''}`,
  `Service: ${proposal.service}`,
  `Valid until: ${proposal.expiresAt ? new Date(proposal.expiresAt).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' }) : 'Until withdrawn'}`,
  '', 'SCOPE',
  ...paragraphLines(proposal.scope),
  '', 'FEES',
  ...(proposal.items || []).flatMap((item) => [
    `${item.description} (Qty ${item.quantity})`,
    `Rate ${money(item.unitPricePaise)} · Discount ${item.discountBps / 100}% · Tax ${item.taxBps / 100}% · Total ${money(item.totalPaise)}`,
  ]),
  '', `Subtotal: ${money(proposal.subtotalPaise)}`,
  `Discount: -${money(proposal.discountPaise)}`,
  `Tax: ${money(proposal.taxPaise)}`,
  `TOTAL: ${money(proposal.totalPaise)}`,
  '', 'TERMS',
  ...paragraphLines(proposal.terms || 'No additional terms specified.'),
];

export const buildCaProposalPdf = (proposal) => {
  const lines = proposalText(proposal);
  const perPage = 43;
  const pages = [];
  for (let index = 0; index < lines.length; index += perPage) pages.push(lines.slice(index, index + perPage));
  const objects = [];
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  const refs = [];
  pages.forEach((rows, index) => {
    const pageId = 4 + index * 2;
    const contentId = pageId + 1;
    refs.push(`${pageId} 0 R`);
    const commands = rows.map((line, rowIndex) => `BT /F1 ${rowIndex < 2 ? 16 : 9} Tf 48 ${790 - rowIndex * 16} Td (${esc(line)}) Tj ET`);
    commands.push(`BT /F1 8 Tf 48 35 Td (Page ${index + 1} of ${pages.length}) Tj ET`);
    const content = commands.join('\n');
    objects[pageId] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`;
    objects[contentId] = `<< /Length ${Buffer.byteLength(content, 'ascii')} >>\nstream\n${content}\nendstream`;
  });
  objects[2] = `<< /Type /Pages /Kids [${refs.join(' ')}] /Count ${pages.length} >>`;
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let id = 1; id < objects.length; id += 1) {
    offsets[id] = Buffer.byteLength(pdf, 'ascii');
    pdf += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(pdf, 'ascii');
  pdf += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id += 1) pdf += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(pdf, 'ascii');
};
