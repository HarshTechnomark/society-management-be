import { describe, expect, it } from 'vitest';
import ExcelJS from 'exceljs';
import { paiseToDecimal } from '../../../src/modules/reports/reports.paging';
import {
  asOfLine,
  csvValue,
  inrGrouped,
  writeCsv,
  writePdf,
  writeXlsx,
  type ExportTable,
} from '../../../src/modules/reports/reports.writers';
import { nextRunAt, nextRuns } from '../../../src/modules/reports/reports.schedules.next';
import type { ColumnDef } from '../../../src/modules/reports/reports.registry';

const cols: ColumnDef[] = [
  { key: 'unitLabel', label: 'Flat', type: 'TEXT' },
  { key: 'overduePaise', label: 'Overdue', type: 'MONEY' },
  { key: 'dueDate', label: 'Due', type: 'DATE' },
  { key: 'paidAt', label: 'Paid at', type: 'DATETIME' },
  { key: 'days', label: 'Days', type: 'INT' },
];
const table = (o: Partial<ExportTable> = {}): ExportTable => ({
  title: 'Defaulters',
  societyName: 'Sky Heights CHS',
  timezone: 'Asia/Kolkata',
  generatedAt: '2026-10-30T04:35:00.000Z',
  filters: ['minDaysOverdue: 90'],
  columns: cols,
  rows: [
    {
      unitLabel: 'A-101',
      overduePaise: 1234567,
      dueDate: '2026-07-10',
      paidAt: '2026-10-30T18:40:00.000Z',
      days: 112,
    },
    { unitLabel: '=SUM(A1)', overduePaise: 5, dueDate: '2026-07-10', paidAt: null, days: 90 },
  ],
  totals: { overduePaise: 1234572 },
  ...o,
});

describe('module 24 part 24.4: writers (BR-24-20) and next-run math (BR-24-28)', () => {
  it('T24-26 paise to rupee text without floating point', () => {
    expect([1234567, 5, 0, 100, -250].map(paiseToDecimal)).toEqual([
      '12345.67',
      '0.05',
      '0.00',
      '1.00',
      '-2.50',
    ]);
    expect(inrGrouped(1234567890)).toBe('1,23,45,678.90');
  });

  it('T24-25 CSV cells starting with =, @, -, + or tab get a leading quote; numbers do not', () => {
    const t: ColumnDef = { key: 'x', label: 'X', type: 'TEXT' };
    expect(
      ['=SUM(A1)', '@cmd', '-1+1', '\tx', '+1', 'plain'].map(v => csvValue(t, v, 'Asia/Kolkata')),
    ).toEqual(["'=SUM(A1)", "'@cmd", "'-1+1", "'\tx", "'+1", 'plain']);
    expect(csvValue({ key: 'm', label: 'M', type: 'MONEY' }, -250, 'Asia/Kolkata')).toBe('-2.50');
    expect(csvValue(t, 'a,"b"', 'Asia/Kolkata')).toBe('"a,""b"""');
  });

  it('CSV: BOM, CRLF, money header "(INR)", society-local timestamps, empty nulls', () => {
    const text = writeCsv(table()).toString('utf8');
    expect(text.startsWith('﻿')).toBe(true);
    const lines = text.slice(1).split('\r\n');
    expect(lines[0]).toBe('Flat,Overdue (INR),Due,Paid at,Days');
    expect(lines[1]).toBe('A-101,12345.67,2026-07-10,2026-10-31 00:10,112');
    expect(lines[2]).toBe("'=SUM(A1),0.05,2026-07-10,,90");
    expect(lines[3]).toBe('');
  });

  it('XLSX: preamble with "Data as of", frozen header, money as numbers in Indian format, dates as dates', async () => {
    const buf = await writeXlsx(table());
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf as never);
    const ws = wb.worksheets[0]!;
    expect(ws.getCell('A1').value).toBe('Sky Heights CHS');
    expect(ws.getCell('A3').value).toBe('Data as of 30 Oct 2026 10:05 (Asia/Kolkata)');
    const headerRow = 6;
    expect(ws.getRow(headerRow).getCell(2).value).toBe('Overdue (INR)');
    expect(ws.getRow(headerRow + 1).getCell(2).value).toBe(12345.67);
    expect(ws.getColumn(2).numFmt).toContain('##,##0.00');
    expect(ws.getRow(headerRow + 1).getCell(3).value).toBeInstanceOf(Date);
    expect(ws.views[0]).toMatchObject({ state: 'frozen', ySplit: headerRow });
    expect(ws.getRow(headerRow + 3).getCell(1).value).toBe('Total');
  });

  it('PDF: A4 portrait up to 6 columns, landscape above, "Page n of m" footer on every page', () => {
    const portrait = writePdf(table()).toString('latin1');
    expect(portrait.startsWith('%PDF-1.4')).toBe(true);
    expect(portrait).toContain('/MediaBox [0 0 595.28 841.89]');
    expect(portrait).toContain('(Page 1 of 1)');
    expect(portrait).toContain('Data as of 30 Oct 2026 10:05');
    const wide = [
      ...cols,
      { key: 'a', label: 'A', type: 'TEXT' as const },
      { key: 'b', label: 'B', type: 'TEXT' as const },
    ];
    const many = Array.from({ length: 120 }, (_, i) => ({ unitLabel: `A-${i}`, overduePaise: i * 100 }));
    const land = writePdf(table({ columns: wide, rows: many })).toString('latin1');
    expect(land).toContain('/MediaBox [0 0 841.89 595.28]');
    const pages = Number(/\/Count (\d+)/.exec(land)![1]);
    expect(pages).toBeGreaterThan(1);
    expect(land).toContain(`(Page ${pages} of ${pages})`);
  });

  it('as-of line uses the society time zone', () => {
    expect(asOfLine('2026-10-30T19:30:00.000Z', 'Asia/Kolkata')).toBe(
      'Data as of 31 Oct 2026 01:00 (Asia/Kolkata)',
    );
  });

  it('T24-43 nextRunAt: WEEKLY Mon 09:00, MONTHLY 28 at 23:55, DAILY 00:00 (created Tue 2026-10-27 10:00 IST)', () => {
    const at = new Date('2026-10-27T04:30:00Z');
    const w = { frequency: 'WEEKLY' as const, dayOfWeek: 1, dayOfMonth: null, timeOfDay: '09:00' };
    expect(nextRunAt(w, 'Asia/Kolkata', at).toISOString()).toBe('2026-11-02T03:30:00.000Z');
    expect(
      nextRunAt(
        { frequency: 'MONTHLY', dayOfWeek: null, dayOfMonth: 28, timeOfDay: '23:55' },
        'Asia/Kolkata',
        at,
      ).toISOString(),
    ).toBe('2026-10-28T18:25:00.000Z');
    expect(
      nextRunAt(
        { frequency: 'DAILY', dayOfWeek: null, dayOfMonth: null, timeOfDay: '00:00' },
        'Asia/Kolkata',
        at,
      ).toISOString(),
    ).toBe('2026-10-27T18:30:00.000Z');
    expect(nextRuns(w, 'Asia/Kolkata', at).map(d => d.toISOString())).toEqual([
      '2026-11-02T03:30:00.000Z',
      '2026-11-09T03:30:00.000Z',
      '2026-11-16T03:30:00.000Z',
    ]);
    // a slot exactly now is not "next"; MONTHLY rolls over to the next month
    const m = { frequency: 'MONTHLY' as const, dayOfWeek: null, dayOfMonth: 1, timeOfDay: '06:00' };
    expect(nextRunAt(m, 'Asia/Kolkata', new Date('2026-12-01T00:30:00Z')).toISOString()).toBe(
      '2027-01-01T00:30:00.000Z',
    );
  });
});
