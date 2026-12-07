import { qrMatrix } from '../billing/billing.pdf.render';
import { PAGE_H, PAGE_W, PdfDoc } from '../platform-billing/platform-billing.pdf-writer';
import type { QrLayout } from './vendors.constants';

/**
 * Part 21.4: the printable QR tag sheet (8.5.4, `vendors:render-qr-sheet`). A4 portrait, same dependency-free writer as the PO PDF; each tag
 * is a cut-guide box with the QR code (BR-21-50 URL, drawn from `qrcode-generator` like the module 11 bill QR), the asset code and the name.
 * `A4_24` = 3 columns × 8 rows (small stickers, QR left of the text); `A4_8` = 2 columns × 4 rows (large plates, text under the QR).
 */
export interface QrSheetTag {
  assetCode: string;
  name: string;
  url: string;
}

const GRID: Record<QrLayout, { cols: number; rows: number }> = {
  A4_24: { cols: 3, rows: 8 },
  A4_8: { cols: 2, rows: 4 },
};
const MARGIN = 20;

/** Draws the QR modules in a `size` square at (x, y); dark runs of a row become one rectangle. */
function drawQr(d: PdfDoc, x: number, y: number, size: number, text: string): void {
  const m = qrMatrix(text);
  const cell = size / m.length;
  for (let r = 0; r < m.length; r++) {
    let c = 0;
    while (c < m.length) {
      if (!m[r]![c]) {
        c++;
        continue;
      }
      const start = c;
      while (c < m.length && m[r]![c]) c++;
      d.rect(x + start * cell, y + r * cell, (c - start) * cell, cell, 0);
    }
  }
}

export function renderQrSheetPdf(input: { layout: string; tags: QrSheetTag[] }): Buffer {
  const layout: QrLayout = input.layout === 'A4_8' ? 'A4_8' : 'A4_24';
  const { cols, rows } = GRID[layout];
  const perPage = cols * rows;
  const w = (PAGE_W - 2 * MARGIN) / cols;
  const h = (PAGE_H - 2 * MARGIN) / rows;
  const d = new PdfDoc();
  input.tags.forEach((tag, i) => {
    if (i > 0 && i % perPage === 0) d.addPage();
    const slot = i % perPage;
    const x = MARGIN + (slot % cols) * w;
    const y = MARGIN + Math.floor(slot / cols) * h;
    d.rect(x + 2, y + 2, w - 4, h - 4);
    if (layout === 'A4_24') {
      const q = h - 16;
      drawQr(d, x + 8, y + 8, q, tag.url);
      const tx = x + q + 16;
      const tw = w - q - 24;
      d.text(tx, y + 30, tag.assetCode, { size: 10, bold: true, maxWidth: tw });
      d.text(tx, y + 44, tag.name, { size: 8, maxWidth: tw });
      d.text(tx, y + h - 14, 'Scan to open', { size: 6.5, maxWidth: tw });
    } else {
      const q = Math.min(w - 40, h - 64);
      drawQr(d, x + (w - q) / 2, y + 12, q, tag.url);
      d.text(x + w / 2, y + q + 32, tag.assetCode, {
        size: 14,
        bold: true,
        align: 'center',
        maxWidth: w - 20,
      });
      d.text(x + w / 2, y + q + 48, tag.name, { size: 10, align: 'center', maxWidth: w - 20 });
    }
  });
  return d.build(`Asset QR tags (${input.tags.length})`);
}
