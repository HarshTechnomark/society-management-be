import ExcelJS from 'exceljs';
import { escapeCsvInjection } from '../society-setup/society-setup.csv';
import { textWidth } from '../platform-billing/platform-billing.pdf-writer';
import type { ExportFormat } from './reports.constants';
import { paiseToDecimal } from './reports.paging';
import type { ColumnDef } from './reports.registry';

/**
 * Part 24.4 export writers (BR-24-9, BR-24-20). Pure functions: a table in, a file out.
 * - CSV: UTF-8 with BOM, comma separated, `\r\n`, formula guard (`'` before `=`, `+`, `-`, `@`, tab, CR) on every TEXT-like cell, money as
 *   one `<Label> (INR)` column holding the paise as a plain decimal (no float arithmetic), dates `YYYY-MM-DD`, timestamps `YYYY-MM-DD HH:mm`
 *   in society time. The CSV is the bare table (no preamble) so it imports cleanly.
 * - XLSX (`exceljs`): preamble (society, title, "Data as of …", filters), header row frozen, money as numbers with the Indian format, dates
 *   as real dates.
 * - PDF: A4, landscape above 6 columns, header (society, title, as-of line, filters) on every page and the footer "Page n of m". Uses the
 *   module 06/11 Helvetica metrics (`textWidth`); the page builder is local because that writer has no landscape pages or page footers.
 */
export interface ExportTable {
  title: string;
  societyName: string;
  timezone: string;
  /** ISO UTC; printed as "Data as of 30 Oct 2026 10:05 (Asia/Kolkata)". */
  generatedAt: string;
  /** Resolved filters, one `label: value` per entry. */
  filters: string[];
  columns: readonly ColumnDef[];
  rows: Record<string, unknown>[];
  /** Totals row keyed like the rows (optional). */
  totals?: Record<string, unknown>;
}

export const CONTENT_TYPE: Record<ExportFormat, string> = {
  CSV: 'text/csv',
  XLSX: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  PDF: 'application/pdf',
};
export const EXTENSION: Record<ExportFormat, string> = { CSV: 'csv', XLSX: 'xlsx', PDF: 'pdf' };

// ------------------------------------------------------------------ value formatting
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** `YYYY-MM-DD HH:mm` of an instant in the society time zone. */
export function localStamp(iso: unknown, timezone: string): string {
  const d = iso instanceof Date ? iso : new Date(String(iso));
  if (Number.isNaN(d.getTime())) return String(iso ?? '');
  const p = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(d);
  const g = (t: string) => p.find(x => x.type === t)!.value;
  return `${g('year')}-${g('month')}-${g('day')} ${g('hour')}:${g('minute')}`;
}
/** BR-24-9: "Data as of 30 Oct 2026 10:05 (Asia/Kolkata)". */
export function asOfLine(generatedAt: string, timezone: string): string {
  const s = localStamp(generatedAt, timezone);
  const [date, time] = s.split(' ');
  const [y, m, d] = (date ?? '').split('-');
  return `Data as of ${Number(d)} ${MONTHS[Number(m) - 1] ?? ''} ${y} ${time} (${timezone})`;
}
/** `1234567` paise → `12,345.67` with Indian grouping (PDF). */
export function inrGrouped(paise: number): string {
  const s = paiseToDecimal(paise);
  const m = /^(-?)(\d+)\.(\d{2})$/.exec(s)!;
  const whole = m[2]!;
  const last3 = whole.slice(-3);
  const rest = whole.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',');
  return `${m[1]}${rest ? `${rest},` : ''}${last3}.${m[3]}`;
}
const minutesText = (v: unknown): string => {
  const n = Number(v);
  if (v === null || v === undefined || v === '' || !Number.isFinite(n)) return '';
  const h = Math.trunc(n / 60);
  const m = Math.round(n % 60);
  return h ? `${h} h ${m} m` : `${m} m`;
};
const isMoney = (c: ColumnDef) => c.type === 'MONEY';
const isNum = (c: ColumnDef) => c.type === 'MONEY' || c.type === 'INT' || c.type === 'DURATION';
const asText = (v: unknown): string => {
  if (v === null || v === undefined) return '';
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (Array.isArray(v)) return v.map(asText).join('; ');
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
};

/** Header text of a column in files (money gets the currency suffix of BR-24-20). */
export const headerOf = (c: ColumnDef): string => (isMoney(c) ? `${c.label} (INR)` : c.label);

// ------------------------------------------------------------------ CSV
/** One CSV cell; generated numbers are never escaped, every other value goes through the formula guard. */
export function csvValue(c: ColumnDef, v: unknown, timezone: string): string {
  if (v === null || v === undefined || v === '') return '';
  let text: string;
  if (c.type === 'MONEY') {
    if (typeof v !== 'number' || !Number.isInteger(v)) return quote(escapeCsvInjection(asText(v)));
    return paiseToDecimal(v);
  }
  if ((c.type === 'INT' || c.type === 'DURATION') && typeof v === 'number') return String(v);
  if (c.type === 'DATETIME') text = localStamp(v, timezone);
  else if (c.type === 'DATE') text = String(v).slice(0, 10);
  else text = asText(v);
  return quote(escapeCsvInjection(text));
}
const quote = (t: string): string => (/[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t);

const BOM = '﻿';
export function writeCsv(t: ExportTable): Buffer {
  const lines = [t.columns.map(c => quote(escapeCsvInjection(headerOf(c)))).join(',')];
  for (const r of t.rows) lines.push(t.columns.map(c => csvValue(c, r[c.key], t.timezone)).join(','));
  return Buffer.from(`${BOM}${lines.join('\r\n')}\r\n`, 'utf8');
}

// ------------------------------------------------------------------ XLSX
/** Indian grouping (lakh, crore) for money cells. */
export const INR_FORMAT = '[>=10000000]##\\,##\\,##\\,##0.00;[>=100000]##\\,##\\,##0.00;##,##0.00';

function xlsxValue(c: ColumnDef, v: unknown, timezone: string): ExcelJS.CellValue {
  if (v === null || v === undefined || v === '') return null;
  if (c.type === 'MONEY' && typeof v === 'number' && Number.isInteger(v)) return Number(paiseToDecimal(v));
  if ((c.type === 'INT' || c.type === 'DURATION') && typeof v === 'number') return v;
  if (c.type === 'DATE' && /^\d{4}-\d{2}-\d{2}/.test(String(v))) {
    const [y, m, d] = String(v).slice(0, 10).split('-').map(Number);
    return new Date(Date.UTC(y!, m! - 1, d!));
  }
  if (c.type === 'DATETIME') return localStamp(v, timezone);
  return asText(v);
}

export async function writeXlsx(t: ExportTable): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.created = new Date(t.generatedAt);
  const ws = wb.addWorksheet(t.title.slice(0, 31).replace(/[\\/?*[\]:]/g, ' ') || 'Report');
  ws.addRow([t.societyName]).font = { bold: true, size: 13 };
  ws.addRow([t.title]).font = { bold: true };
  ws.addRow([asOfLine(t.generatedAt, t.timezone)]);
  for (const f of t.filters) ws.addRow([f]);
  ws.addRow([]);
  const header = ws.addRow(t.columns.map(headerOf));
  header.font = { bold: true };
  const headerRow = header.number;
  for (const r of t.rows) ws.addRow(t.columns.map(c => xlsxValue(c, r[c.key], t.timezone)));
  if (t.totals && Object.keys(t.totals).length) {
    const tr = ws.addRow(
      t.columns.map((c, i) =>
        i === 0 && !(c.key in t.totals!) ? 'Total' : xlsxValue(c, t.totals![c.key], t.timezone),
      ),
    );
    tr.font = { bold: true };
  }
  t.columns.forEach((c, i) => {
    const col = ws.getColumn(i + 1);
    col.width = Math.min(Math.max(headerOf(c).length + 2, 12), 40);
    if (isMoney(c)) col.numFmt = INR_FORMAT;
    if (c.type === 'DATE') col.numFmt = 'yyyy-mm-dd';
  });
  ws.views = [{ state: 'frozen', ySplit: headerRow }];
  return Buffer.from(await wb.xlsx.writeBuffer());
}

// ------------------------------------------------------------------ PDF
const REPLACE: Record<string, string> = {
  '₹': 'Rs.',
  '−': '-',
  '–': '-',
  '—': '-',
  '’': "'",
  '‘': "'",
  '“': '"',
  '”': '"',
  '·': '-',
};
const winAnsi = (s: string): string => {
  let out = '';
  for (const ch of s) {
    const r = REPLACE[ch];
    const code = ch.charCodeAt(0);
    out += r !== undefined ? r : code >= 32 && code <= 255 ? ch : '?';
  }
  return out;
};
const pdfEsc = (s: string): string => winAnsi(s).replace(/([\\()])/g, '\\$1');

/** Minimal A4 PDF pages (portrait or landscape) with the two Helvetica fonts. */
class PdfPages {
  readonly pages: string[][] = [[]];
  constructor(
    readonly w: number,
    readonly h: number,
  ) {}
  addPage(): void {
    this.pages.push([]);
  }
  text(
    page: number,
    x: number,
    y: number,
    s: string,
    o: { size?: number; bold?: boolean; align?: 'left' | 'right'; maxWidth?: number } = {},
  ) {
    const size = o.size ?? 8;
    let str = winAnsi(s);
    if (o.maxWidth)
      while (str.length > 1 && textWidth(str, size, o.bold) > o.maxWidth) str = str.slice(0, -1);
    const px = o.align === 'right' ? x - textWidth(str, size, o.bold) : x;
    this.pages[page]!.push(
      `BT /${o.bold ? 'F2' : 'F1'} ${size} Tf ${px.toFixed(2)} ${(this.h - y).toFixed(2)} Td (${pdfEsc(str)}) Tj ET`,
    );
  }
  line(page: number, x1: number, y1: number, x2: number, y2: number, width = 0.5) {
    this.pages[page]!.push(
      `${width} w ${x1.toFixed(2)} ${(this.h - y1).toFixed(2)} m ${x2.toFixed(2)} ${(this.h - y2).toFixed(2)} l S`,
    );
  }
  build(title: string): Buffer {
    const objs: Buffer[] = [];
    const add = (s: string | Buffer): number => {
      objs.push(typeof s === 'string' ? Buffer.from(s, 'latin1') : s);
      return objs.length;
    };
    add('<< /Type /Catalog /Pages 2 0 R >>');
    add('');
    add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
    add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
    const kids: number[] = [];
    for (const p of this.pages) {
      const content = Buffer.from(p.join('\n'), 'latin1');
      const c = add(
        Buffer.concat([
          Buffer.from(`<< /Length ${content.length} >>\nstream\n`),
          content,
          Buffer.from('\nendstream'),
        ]),
      );
      kids.push(
        add(
          `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${this.w} ${this.h}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${c} 0 R >>`,
        ),
      );
    }
    objs[1] = Buffer.from(
      `<< /Type /Pages /Kids [${kids.map(k => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`,
      'latin1',
    );
    const info = add(`<< /Title (${pdfEsc(title)}) /Producer (SocietyApp) >>`);
    const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')];
    const offsets: number[] = [];
    let pos = chunks[0]!.length;
    objs.forEach((o, i) => {
      offsets.push(pos);
      const b = Buffer.concat([
        Buffer.from(`${i + 1} 0 obj\n`, 'latin1'),
        o,
        Buffer.from('\nendobj\n', 'latin1'),
      ]);
      chunks.push(b);
      pos += b.length;
    });
    const xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
    chunks.push(
      Buffer.from(
        `${xref}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Info ${info} 0 R >>\nstartxref\n${pos}\n%%EOF\n`,
        'latin1',
      ),
    );
    return Buffer.concat(chunks);
  }
}

export const A4 = { short: 595.28, long: 841.89 };
/** PDF cell text (money with Indian grouping, durations as `2 h 10 m`). */
export function pdfValue(c: ColumnDef, v: unknown, timezone: string): string {
  if (v === null || v === undefined || v === '') return '';
  if (c.type === 'MONEY' && typeof v === 'number' && Number.isInteger(v)) return inrGrouped(v);
  if (c.type === 'DURATION') return minutesText(v);
  if (c.type === 'DATETIME') return localStamp(v, timezone);
  if (c.type === 'DATE') return String(v).slice(0, 10);
  return asText(v);
}

export function writePdf(t: ExportTable): Buffer {
  const landscape = t.columns.length > 6;
  const doc = new PdfPages(landscape ? A4.long : A4.short, landscape ? A4.short : A4.long);
  const L = 32;
  const R = doc.w - 32;
  const cells = (r: Record<string, unknown>) => t.columns.map(c => pdfValue(c, r[c.key], t.timezone));
  const sample = t.rows.slice(0, 200).map(cells);
  const weight = t.columns.map((c, i) =>
    Math.min(Math.max(headerOf(c).length, ...sample.map(r => r[i]!.length), 5), isNum(c) ? 16 : 36),
  );
  const sum = weight.reduce((a, b) => a + b, 0) || 1;
  const widths = weight.map(x => ((R - L) * x) / sum);
  const xs = widths.map((_, i) => L + widths.slice(0, i).reduce((a, b) => a + b, 0));
  const asOf = asOfLine(t.generatedAt, t.timezone);
  let page = 0;
  const head = (): number => {
    doc.text(page, L, 40, t.societyName, { size: 12, bold: true, maxWidth: R - L });
    doc.text(page, L, 55, t.title, { size: 10.5, bold: true, maxWidth: R - L });
    doc.text(page, L, 68, asOf, { size: 8 });
    let y = 80;
    const filters = t.filters.join('  |  ');
    if (filters) {
      doc.text(page, L, y, filters, { size: 7.5, maxWidth: R - L });
      y += 12;
    }
    y += 6;
    t.columns.forEach((c, i) =>
      isNum(c)
        ? doc.text(page, xs[i]! + widths[i]! - 3, y, headerOf(c), {
            size: 7.5,
            bold: true,
            align: 'right',
            maxWidth: widths[i]! - 5,
          })
        : doc.text(page, xs[i]! + 2, y, headerOf(c), { size: 7.5, bold: true, maxWidth: widths[i]! - 5 }),
    );
    doc.line(page, L, y + 4, R, y + 4, 0.8);
    return y + 15;
  };
  let y = head();
  const put = (values: string[], bold: boolean) => {
    if (y > doc.h - 50) {
      doc.addPage();
      page++;
      y = head();
    }
    values.forEach((v, i) =>
      isNum(t.columns[i]!)
        ? doc.text(page, xs[i]! + widths[i]! - 3, y, v, {
            size: 7.5,
            bold,
            align: 'right',
            maxWidth: widths[i]! - 5,
          })
        : doc.text(page, xs[i]! + 2, y, v, { size: 7.5, bold, maxWidth: widths[i]! - 5 }),
    );
    y += 11;
  };
  for (const r of t.rows) put(cells(r), false);
  if (!t.rows.length)
    put(
      t.columns.map((_, i) => (i === 0 ? 'No rows' : '')),
      false,
    );
  if (t.totals && Object.keys(t.totals).length) {
    doc.line(page, L, y - 8, R, y - 8, 0.5);
    put(
      t.columns.map((c, i) =>
        i === 0 && !(c.key in t.totals!) ? 'Total' : pdfValue(c, t.totals![c.key], t.timezone),
      ),
      true,
    );
  }
  const n = doc.pages.length;
  for (let p = 0; p < n; p++)
    doc.text(p, R, doc.h - 24, `Page ${p + 1} of ${n}`, { size: 7.5, align: 'right' });
  return doc.build(t.title);
}

/** The file for a format. */
export async function writeExport(format: ExportFormat, t: ExportTable): Promise<Buffer> {
  if (format === 'CSV') return writeCsv(t);
  if (format === 'XLSX') return writeXlsx(t);
  return writePdf(t);
}
