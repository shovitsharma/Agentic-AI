const esc = (value) => String(value ?? '')
  .normalize('NFKD')
  .replace(/[^\x20-\x7E]/g, ' ')
  .replace(/[()\\]/g, '\\$&')
  .slice(0, 180);

const money = (paise) => `INR ${(Number(paise || 0) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const dateLabel = (value) => value
  ? new Date(value).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' })
  : 'Not set';

// Standard AFM glyph widths for Helvetica and Helvetica-Bold
const helveticaWidths = {
  ' ': 278, '!': 278, '\"': 355, '#': 556, '$': 556, '%': 889, '&': 667, '\'': 222,
  '(': 333, ')': 333, '*': 389, '+': 584, ',': 278, '-': 333, '.': 278, '/': 278,
  '0': 556, '1': 556, '2': 556, '3': 556, '4': 556, '5': 556, '6': 556, '7': 556,
  '8': 556, '9': 556, ':': 278, ';': 278, '<': 584, '=': 584, '>': 584, '?': 556,
  '@': 1015, 'A': 667, 'B': 667, 'C': 722, 'D': 722, 'E': 667, 'F': 611, 'G': 778,
  'H': 722, 'I': 278, 'J': 500, 'K': 667, 'L': 556, 'M': 833, 'N': 722, 'O': 778,
  'P': 667, 'Q': 778, 'R': 722, 'S': 667, 'T': 611, 'U': 722, 'V': 667, 'W': 944,
  'X': 667, 'Y': 667, 'Z': 611, 'a': 556, 'b': 556, 'c': 500, 'd': 556, 'e': 556,
  'f': 278, 'g': 556, 'h': 556, 'i': 222, 'j': 222, 'k': 500, 'l': 222, 'm': 833,
  'n': 556, 'o': 556, 'p': 556, 'q': 556, 'r': 333, 's': 500, 't': 278, 'u': 556,
  'v': 500, 'w': 722, 'x': 500, 'y': 500, 'z': 500
};

const helveticaBoldWidths = {
  ...helveticaWidths,
  'A': 722, 'B': 722, 'C': 722, 'D': 722, 'E': 667, 'F': 611, 'G': 778,
  'H': 722, 'I': 278, 'J': 556, 'K': 722, 'L': 611, 'M': 833, 'N': 722,
  'O': 778, 'P': 667, 'Q': 778, 'R': 722, 'S': 667, 'T': 667, 'U': 722,
  'V': 667, 'W': 944, 'X': 667, 'Y': 667, 'Z': 611
};

const calcStringWidth = (str, font, size) => {
  const map = (font === '/F2' || font === '/F4' || font === '/F6') ? helveticaBoldWidths : helveticaWidths;
  let total = 0;
  for (const ch of String(str ?? '')) {
    total += (map[ch] || 556);
  }
  return (total / 1000) * size;
};

const drawTextLeft = (str, x, y, font, size) =>
  `BT ${font} ${size} Tf ${Math.round(x)} ${Math.round(y)} Td (${esc(str)}) Tj ET`;

const drawTextRight = (str, xRight, y, font, size) => {
  const w = calcStringWidth(str, font, size);
  return `BT ${font} ${size} Tf ${Math.round(xRight - w)} ${Math.round(y)} Td (${esc(str)}) Tj ET`;
};

const drawTextCenter = (str, xCenter, y, font, size) => {
  const w = calcStringWidth(str, font, size);
  return `BT ${font} ${size} Tf ${Math.round(xCenter - w / 2)} ${Math.round(y)} Td (${esc(str)}) Tj ET`;
};

const roundedRect = (x, y, w, h, r, op = 'f') => {
  const k = 0.552284749831 * r;
  const x0 = x, x1 = x + r, x2 = x + w - r, x3 = x + w;
  const y0 = y, y1 = y + r, y2 = y + h - r, y3 = y + h;
  return [
    `${x1} ${y0} m`,
    `${x2} ${y0} l`,
    `${x2 + k} ${y0} ${x3} ${y1 - k} ${x3} ${y1} c`,
    `${x3} ${y2} l`,
    `${x3} ${y2 + k} ${x2 + k} ${y3} ${x2} ${y3} c`,
    `${x1} ${y3} l`,
    `${x1 - k} ${y3} ${x0} ${y2 + k} ${x0} ${y2} c`,
    `${x0} ${y1} l`,
    `${x0} ${y1 - k} ${x1 - k} ${y0} ${x1} ${y0} c`,
    op
  ].join(' ');
};

const topTab = (x, yTop, w, h, r) => {
  const k = 0.552284749831 * r;
  const yBot = yTop - h;
  return [
    `${x} ${yTop} m`,
    `${x} ${yBot + r} l`,
    `${x} ${yBot + r - k} ${x + r - k} ${yBot} ${x + r} ${yBot} c`,
    `${x + w - r} ${yBot} l`,
    `${x + w - r + k} ${yBot} ${x + w} ${yBot + r - k} ${x + w} ${yBot + r} c`,
    `${x + w} ${yTop} l`,
    'f'
  ].join(' ');
};

const drawLotus = (cx, cy, scale = 1) => {
  const s = scale;
  return [
    'q',
    '0.969 0.953 0.929 RG',
    '1.2 w',
    '1 J 1 j',
    `${cx} ${cy - 14 * s} m`,
    `${cx - 6 * s} ${cy - 6 * s} ${cx - 6 * s} ${cy + 10 * s} ${cx} ${cy + 18 * s} c`,
    `${cx + 6 * s} ${cy + 10 * s} ${cx + 6 * s} ${cy - 6 * s} ${cx} ${cy - 14 * s} c`,
    'S',
    `${cx - 2 * s} ${cy - 14 * s} m`,
    `${cx - 14 * s} ${cy - 7 * s} ${cx - 18 * s} ${cy + 7 * s} ${cx - 12 * s} ${cy + 14 * s} c`,
    `${cx - 8 * s} ${cy + 8 * s} ${cx - 4 * s} ${cy} ${cx} ${cy - 12 * s} c`,
    'S',
    `${cx + 2 * s} ${cy - 14 * s} m`,
    `${cx + 14 * s} ${cy - 7 * s} ${cx + 18 * s} ${cy + 7 * s} ${cx + 12 * s} ${cy + 14 * s} c`,
    `${cx + 8 * s} ${cy + 8 * s} ${cx + 4 * s} ${cy} ${cx} ${cy - 12 * s} c`,
    'S',
    `${cx - 2 * s} ${cy - 16 * s} m`,
    `${cx - 14 * s} ${cy - 16 * s} ${cx - 20 * s} ${cy - 7 * s} ${cx - 20 * s} ${cy} c`,
    `${cx - 14 * s} ${cy - 4 * s} ${cx - 8 * s} ${cy - 10 * s} ${cx} ${cy - 14 * s} c`,
    'S',
    `${cx + 2 * s} ${cy - 16 * s} m`,
    `${cx + 14 * s} ${cy - 16 * s} ${cx + 20 * s} ${cy - 7 * s} ${cx + 20 * s} ${cy} c`,
    `${cx + 14 * s} ${cy - 4 * s} ${cx + 8 * s} ${cy - 10 * s} ${cx} ${cy - 14 * s} c`,
    'S',
    'Q'
  ].join('\n');
};

export const buildCaInvoicePdf = (invoice, clientData = null, firmData = null) => {
  const firm = {
    name: firmData?.name || process.env.FIRM_NAME || 'Tezcall CA',
    address: firmData?.address || process.env.FIRM_ADDRESS || 'Level 4, Prestige Meridian, MG Road, Bengaluru 560001',
    phone: firmData?.phone || process.env.FIRM_PHONE || '+91 80 4123 4567',
    email: firmData?.email || process.env.FIRM_EMAIL || 'billing@tezcall.com',
    bank: {
      accountNumber: firmData?.bankDetails?.accountNumber || process.env.BANK_ACCOUNT_NUMBER || '50200012345678',
      accountName: firmData?.bankDetails?.accountName || process.env.BANK_ACCOUNT_NAME || 'Tezcall CA Advisory LLP',
      ifsc: firmData?.bankDetails?.ifsc || process.env.BANK_IFSC || 'HDFC0000123',
      upiId: firmData?.bankDetails?.upiId || process.env.FIRM_UPI_ID || 'tezcallca@hdfcbank'
    }
  };

  const client = invoice.client || clientData || {};
  const clientName = client.name || invoice.clientName || 'Client';
  const clientAddr = client.profile?.addresses?.[0]
    ? `${client.profile.addresses[0].line1 || ''}, ${client.profile.addresses[0].city || ''}`
    : (invoice.clientAddress || '');
  const clientContact = [client.phone, client.email].filter(Boolean).join('   ');
  const clientTax = [client.profile?.gstin ? `GSTIN: ${client.profile.gstin}` : '', client.profile?.pan ? `PAN: ${client.profile.pan}` : ''].filter(Boolean).join('   ');

  const items = invoice.items || [];
  const itemsPerPage = 7;
  const totalPages = Math.max(1, Math.ceil(items.length / itemsPerPage));

  const pages = [];
  for (let p = 0; p < totalPages; p++) {
    pages.push(items.slice(p * itemsPerPage, (p + 1) * itemsPerPage));
  }

  const objects = [];
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  objects[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>';
  objects[5] = '<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman >>';
  objects[6] = '<< /Type /Font /Subtype /Type1 /BaseFont /Times-Bold >>';
  objects[7] = '<< /Type /Font /Subtype /Type1 /BaseFont /Times-Italic >>';

  const pageRefs = [];
  pages.forEach((pageItems, pageIdx) => {
    const pageNum = pageIdx + 1;
    const isLastPage = pageNum === totalPages;
    const pageId = 8 + pageIdx * 2;
    const contentId = pageId + 1;
    pageRefs.push(`${pageId} 0 R`);

    const cmds = [];

    // 1. Page Background: Soft Warm Cream / Biscuit #F4EFEA
    cmds.push('q 0.957 0.937 0.920 rg 0 0 595 842 re f Q');

    // 2. Top-left dark brown tab #4A2511
    cmds.push('q 0.290 0.145 0.067 rg ' + topTab(50, 842, 134, 138, 16) + ' Q');

    // Inside Tab: Lotus emblem in soft cream
    cmds.push(drawLotus(117, 788, 1.15));

    // Inside Tab: Firm Name
    const nameParts = firm.name.includes(' ') ? firm.name.split(' ') : [firm.name, ''];
    const line1 = nameParts[0];
    const line2 = nameParts.slice(1).join(' ');
    cmds.push('q 0.976 0.961 0.941 rg');
    if (line2) {
      cmds.push(drawTextCenter(line1, 117, 746, '/F6', 12));
      cmds.push(drawTextCenter(line2, 117, 732, '/F5', 10.5));
    } else {
      cmds.push(drawTextCenter(line1, 117, 738, '/F6', 12));
    }
    cmds.push('Q');

    // 3. Top-right Header: INVOICE in large elegant serif
    cmds.push('q 0.290 0.145 0.067 rg');
    cmds.push('BT /F5 38 Tf 305 744 Td 6.5 Tc (INVOICE) Tj ET');
    cmds.push('0.8 w 0.290 0.145 0.067 RG 395 730 m 545 730 l S');
    cmds.push('Q');

    // 4. Metadata Section
    // Left: INVOICE TO :
    cmds.push('q 0.290 0.145 0.067 rg');
    cmds.push('BT /F4 9.5 Tf 50 655 Td 1.5 Tc (INVOICE TO :) Tj ET');
    cmds.push(drawTextLeft(clientName, 50, 638, '/F6', 12));
    cmds.push('Q');

    cmds.push('q 0.486 0.408 0.349 rg');
    let metaY = 623;
    if (clientAddr) {
      cmds.push(drawTextLeft(clientAddr, 50, metaY, '/F1', 9));
      metaY -= 13;
    }
    if (clientContact) {
      cmds.push(drawTextLeft(clientContact, 50, metaY, '/F1', 8.5));
      metaY -= 13;
    }
    if (clientTax) {
      cmds.push(drawTextLeft(clientTax, 50, metaY, '/F1', 8));
    }
    cmds.push('Q');

    // Right: Invoice No. and Dates
    cmds.push('q 0.290 0.145 0.067 rg');
    const invNoStr = `Invoice No. ${invoice.invoiceNumber}`;
    cmds.push(drawTextRight(invNoStr, 545, 638, '/F4', 10));
    cmds.push('Q');

    cmds.push('q 0.486 0.408 0.349 rg');
    const issueDateStr = `Date: ${dateLabel(invoice.issuedAt || invoice.createdAt)}`;
    cmds.push(drawTextRight(issueDateStr, 545, 623, '/F1', 9));
    const dueDateStr = `Due: ${dateLabel(invoice.dueAt)}`;
    cmds.push(drawTextRight(dueDateStr, 545, 610, '/F1', 9));
    const displayStatus = (!invoice.status || invoice.status === 'draft')
      ? (invoice.deliveryStatus === 'sending' || invoice.deliveryStatus === 'sent' || invoice.isFinal ? 'ISSUED' : 'DRAFT')
      : invoice.status === 'sent'
        ? 'ISSUED'
        : String(invoice.status).toUpperCase();
    const statusStr = `Status: ${displayStatus} · FY ${invoice.financialYear || ''}`;
    cmds.push(drawTextRight(statusStr, 545, 597, '/F2', 8.5));
    cmds.push('Q');

    // 5. Central White Card #FFFFFF
    const cardX = 50, cardY = 190, cardW = 495, cardH = 390;
    cmds.push('q 1 1 1 rg ' + roundedRect(cardX, cardY, cardW, cardH, 12, 'f') + ' Q');

    // Precise Table Column Alignment Coordinates
    // Card spans 50 to 545 (width 495)
    // Table spans 68 to 525 (width 457)
    // Col 1: NO               -> center at 82
    // Col 2: DESCRIPTION      -> left at 105, wraps at 310
    // Col 3: PRICE            -> right at 405
    // Col 4: QTY              -> center at 438
    // Col 5: TOTAL            -> right at 525
    const colNoCenter = 82;
    const colDescLeft = 105;
    const colPriceRight = 405;
    const colQtyCenter = 438;
    const colTotalRight = 525;

    // Inside Card: Table Header
    const thY = 550;
    cmds.push('q 0.290 0.145 0.067 rg');
    cmds.push(drawTextCenter('NO', colNoCenter, thY, '/F4', 8.5));
    cmds.push(drawTextLeft('PRODUCT DESCRIPTION', colDescLeft, thY, '/F4', 8.5));
    cmds.push(drawTextRight('PRICE', colPriceRight, thY, '/F4', 8.5));
    cmds.push(drawTextCenter('QTY', colQtyCenter, thY, '/F4', 8.5));
    cmds.push(drawTextRight('TOTAL', colTotalRight, thY, '/F4', 8.5));
    cmds.push('Q');

    // Divider rule under header from 68 to 525
    cmds.push('q 0.80 0.74 0.68 RG 0.6 w 68 540 m 525 540 l S Q');

    // Table Rows
    let rowY = 520;
    pageItems.forEach((item, idx) => {
      const globalIdx = pageIdx * itemsPerPage + idx + 1;
      const unitPaise = item.unitPricePaise || 0;
      const totalPaise = item.totalPaise || 0;
      const priceStr = money(unitPaise);
      const qtyStr = String(item.quantity || 1);
      const totalStr = money(totalPaise);

      cmds.push('q 0.290 0.145 0.067 rg');
      // Col 1: NO (centered under NO header)
      cmds.push(drawTextCenter(String(globalIdx), colNoCenter, rowY, '/F1', 9));

      // Col 2: DESCRIPTION (left-aligned under PRODUCT DESCRIPTION header)
      const desc = item.description || 'Service Item';
      cmds.push(drawTextLeft(desc.slice(0, 34), colDescLeft, rowY, '/F1', 9));

      // Col 3: PRICE (right-aligned to colPriceRight = 405, under PRICE header)
      cmds.push(drawTextRight(priceStr, colPriceRight, rowY, '/F1', 9));

      // Col 4: QTY (centered to colQtyCenter = 438, under QTY header)
      cmds.push(drawTextCenter(qtyStr, colQtyCenter, rowY, '/F1', 9));

      // Col 5: TOTAL (right-aligned to colTotalRight = 525, under TOTAL header)
      cmds.push(drawTextRight(totalStr, colTotalRight, rowY, '/F1', 9));
      cmds.push('Q');

      // Detail sub-line if discount or tax exists
      if (item.discountBps > 0 || item.taxBps > 0) {
        rowY -= 11;
        const subDetails = [
          item.discountBps ? `Disc: ${item.discountBps / 100}%` : '',
          item.taxBps ? `Tax: ${item.taxBps / 100}%` : ''
        ].filter(Boolean).join('   ');
        cmds.push('q 0.486 0.408 0.349 rg');
        cmds.push(drawTextLeft(subDetails, colDescLeft, rowY, '/F1', 7.5));
        cmds.push('Q');
      }

      rowY -= 21;
    });

    // Divider line under items list
    cmds.push('q 0.80 0.74 0.68 RG 0.6 w 68 320 m 525 320 l S Q');

    // Bottom of Card: Payment Details (Left) and Summary Totals (Right)
    if (isLastPage) {
      // Left: Payment Details
      cmds.push('q 0.290 0.145 0.067 rg');
      cmds.push(drawTextLeft('Payment Details :', 68, 298, '/F4', 9.5));
      cmds.push('Q');

      cmds.push('q 0.486 0.408 0.349 rg');
      cmds.push(drawTextLeft(`Account No : ${firm.bank.accountNumber}`, 68, 281, '/F1', 8.5));
      cmds.push(drawTextLeft(`Account Name : ${firm.bank.accountName}`, 68, 267, '/F1', 8.5));
      cmds.push(drawTextLeft(`IFSC Code : ${firm.bank.ifsc}     UPI ID : ${firm.bank.upiId}`, 68, 253, '/F1', 8.5));
      if (invoice.notes) {
        cmds.push(drawTextLeft(`Note: ${invoice.notes.slice(0, 55)}`, 68, 235, '/F7', 8));
      }
      cmds.push('Q');

      // Right: Summary Totals
      const sumLabelX = 385;
      const subtotalStr = money(invoice.subtotalPaise);
      const discountStr = `-${money(invoice.discountPaise)}`;
      const taxStr = money(invoice.taxPaise);
      const totalStr = money(invoice.totalPaise);
      const paidStr = money(invoice.paidPaise);
      const balDueStr = money(Math.max(0, (invoice.totalPaise || 0) - (invoice.paidPaise || 0)));

      let sumY = 298;
      cmds.push('q 0.290 0.145 0.067 rg');
      cmds.push(drawTextLeft('Subtotal', sumLabelX, sumY, '/F4', 9));
      cmds.push(drawTextRight(subtotalStr, colTotalRight, sumY, '/F1', 9));

      if (invoice.discountPaise > 0) {
        sumY -= 14;
        cmds.push(drawTextLeft('Discount', sumLabelX, sumY, '/F4', 9));
        cmds.push(drawTextRight(discountStr, colTotalRight, sumY, '/F1', 9));
      }

      sumY -= 14;
      const taxBpsAvg = (invoice.taxPaise && invoice.taxablePaise)
        ? Math.round((invoice.taxPaise / invoice.taxablePaise) * 100)
        : null;
      const taxLabel = taxBpsAvg ? `Tax (${taxBpsAvg}%)` : 'Tax';
      cmds.push(drawTextLeft(taxLabel, sumLabelX, sumY, '/F4', 9));
      cmds.push(drawTextRight(taxStr, colTotalRight, sumY, '/F1', 9));

      sumY -= 17;
      cmds.push('0.80 0.74 0.68 RG 0.5 w ' + sumLabelX + ' ' + (sumY + 13) + ' m ' + colTotalRight + ' ' + (sumY + 13) + ' l S');
      cmds.push(drawTextLeft('Total', sumLabelX, sumY, '/F4', 11));
      cmds.push(drawTextRight(totalStr, colTotalRight, sumY, '/F4', 11));

      if (invoice.paidPaise > 0) {
        sumY -= 14;
        cmds.push(drawTextLeft('Paid', sumLabelX, sumY, '/F1', 8.5));
        cmds.push(drawTextRight(paidStr, colTotalRight, sumY, '/F1', 8.5));
        sumY -= 14;
        cmds.push(drawTextLeft('Balance Due', sumLabelX, sumY, '/F4', 9));
        cmds.push(drawTextRight(balDueStr, colTotalRight, sumY, '/F4', 9));
      }
      cmds.push('Q');
    }

    // 6. Below Card: Legal Notice (Left) and Firm Contact Details (Right)
    cmds.push('q 0.486 0.408 0.349 rg');
    cmds.push(drawTextLeft('This is a computer-generated tax invoice issued by Tezcall CA.', 68, 128, '/F1', 8));
    cmds.push(drawTextLeft('All payments are subject to terms & conditions and applicable GST rules.', 68, 115, '/F1', 8));
    cmds.push('Q');

    cmds.push('q 0.290 0.145 0.067 rg');
    cmds.push(drawTextRight(firm.name, 525, 138, '/F4', 10.5));
    cmds.push('Q');

    cmds.push('q 0.486 0.408 0.349 rg');
    cmds.push(drawTextRight(firm.phone, 525, 123, '/F1', 8.5));
    cmds.push(drawTextRight(firm.email, 525, 109, '/F1', 8.5));
    cmds.push(drawTextRight(firm.address, 525, 96, '/F1', 8));
    cmds.push('Q');

    if (totalPages > 1) {
      cmds.push('q 0.486 0.408 0.349 rg');
      const pStr = `Page ${pageNum} of ${totalPages}`;
      cmds.push(drawTextCenter(pStr, 297, 30, '/F1', 7.5));
      cmds.push('Q');
    }

    const content = cmds.join('\n');
    objects[pageId] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R /F4 6 0 R /F5 5 0 R /F6 6 0 R /F7 7 0 R >> >> /Contents ${contentId} 0 R >>`;
    objects[contentId] = `<< /Length ${Buffer.byteLength(content, 'ascii')} >>\nstream\n${content}\nendstream`;
  });

  objects[2] = `<< /Type /Pages /Kids [${pageRefs.join(' ')}] /Count ${totalPages} >>`;

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let id = 1; id < objects.length; id += 1) {
    offsets[id] = Buffer.byteLength(pdf, 'ascii');
    pdf += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(pdf, 'ascii');
  pdf += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id += 1) pdf += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  return Buffer.from(pdf, 'ascii');
};

export const generateInvoicePdf = async (invoice, client, firmDetails) => {
  return buildCaInvoicePdf(invoice, client, firmDetails);
};

export const generateReceiptPdf = async (receipt, invoice, client, firmDetails) => {
  return buildCaInvoicePdf({
    ...invoice,
    invoiceNumber: receipt.receiptNumber || invoice?.invoiceNumber || 'RECEIPT',
    notes: `Payment receipt for ${receipt.paymentMode || 'online'} payment. Ref: ${receipt.transactionRef || 'N/A'}`
  }, client, firmDetails);
};

export default { buildCaInvoicePdf, generateInvoicePdf, generateReceiptPdf };
