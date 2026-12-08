import { monthRange } from './reports.dates';
import { maskPan } from './reports.mask';
import { pageRows, pctString, stableSort } from './reports.paging';
import { readers } from './reports.readers';
import {
  registerReport,
  type ColumnDef,
  type FilterDef,
  type ReadInput,
  type ReadResult,
  type ReportDefinition,
} from './reports.registry';
import './reports.runner.service'; // installs the 24.2 seams wherever the definitions are loaded (API, worker, seed)

/**
 * Part 24.2: definitions of the 8 Basic finance reports, `finance.vendor_payments_tds` and the 7 delegated module 13 statutory reports
 * (5.3, 5.3.1). Each `read` calls owner readers through `readers()` only (BR-24-3); the runner validates, caches, masks and pages.
 */
type Row = Record<string, unknown>;
const n = (v: unknown): number => Number(v ?? 0);
const lower = (d: 'ASC' | 'DESC'): 'asc' | 'desc' => (d === 'DESC' ? 'desc' : 'asc');
const opts = (i: ReadInput) => ({ deadlineMs: i.deadlineMs });
/** BR-24-12: the `buildingId` filter narrowed to the viewer's buildings (both optional). */
function buildingScope(i: ReadInput): number[] | undefined {
  const b = i.params.buildingId as number | null | undefined;
  if (!b) return i.buildingIds;
  if (i.buildingIds && !i.buildingIds.includes(b)) return [0];
  return [b];
}
const money = (key: string, label: string, extra: Partial<ColumnDef> = {}): ColumnDef => ({
  key,
  label,
  type: 'MONEY',
  ...extra,
});
const col = (
  key: string,
  label: string,
  type: ColumnDef['type'] = 'TEXT',
  extra: Partial<ColumnDef> = {},
): ColumnDef => ({
  key,
  label,
  type,
  ...extra,
});
const idFilter = (name: string, required = false): FilterDef => ({
  name,
  type: 'ID',
  ...(required ? { required } : {}),
});
/** Reads every page of a reader (page size `size`) — for small grouped sets the report sorts and pages in memory. */
async function allPages<T>(
  size: number,
  fn: (page: number, limit: number) => Promise<{ rows: T[]; total: number }>,
) {
  const first = await fn(1, size);
  const rows = [...first.rows];
  for (let p = 2; rows.length < first.total; p++) {
    const next = await fn(p, size);
    rows.push(...next.rows);
    if (next.rows.length < size) break;
  }
  return rows;
}
const sum = (rows: Row[], key: string): number => rows.reduce((a, r) => a + n(r[key]), 0);
/** `YYYY-MM` → a CUSTOM range clipped to `today` (drill targets must not end in the future, BR-24-7). */
function monthDrillRange(month: string, today: string): { preset: 'CUSTOM'; from: string; to: string } {
  const r = monthRange(month);
  return { preset: 'CUSTOM', from: r.from, to: r.to > today ? today : r.to };
}
/** Range reports: the resolved `to` (never after today). */
const todayOf = (i: ReadInput): string => (i.dates.to ?? i.dates.asOf)!;

// ------------------------------------------------------------------ module 12 enums (copied: module 24 imports public files only)
export const PAYMENT_METHODS = [
  'UPI',
  'CARD',
  'NETBANKING',
  'WALLET',
  'UPI_AUTOPAY',
  'ENACH',
  'CASH',
  'CHEQUE',
  'NEFT',
  'IMPS',
  'RTGS',
  'UPI_TO_BANK',
] as const;
/** Gateway methods (module 12 sources ONLINE and AUTOPAY); every other method is offline. */
export const ONLINE_METHODS: readonly string[] = [
  'UPI',
  'CARD',
  'NETBANKING',
  'WALLET',
  'UPI_AUTOPAY',
  'ENACH',
];
const EFFECTIVE = ['CAPTURED', 'CONFIRMED', 'RECEIVED', 'DEPOSITED', 'CLEARED'];
const TAKEN_OUT = ['REVERSED', 'BOUNCED', 'RETURNED'];

// ------------------------------------------------------------------ finance.defaulters
const defaulters: ReportDefinition = {
  key: 'finance.defaulters',
  version: 1,
  columns: [
    col('unitLabel', 'Flat'),
    col('ownerName', 'Owner'),
    col('billToNames', 'Bill to'),
    col('ownerMobile', 'Mobile', 'PHONE'),
    money('overduePaise', 'Overdue'),
    col('oldestDueDate', 'Oldest due date', 'DATE'),
    col('daysOverdue', 'Days late', 'INT'),
    col('invoiceCount', 'Bills', 'INT'),
  ],
  filters: [
    { name: 'minDaysOverdue', type: 'INT', min: 1, max: 3650, default: 90 },
    { name: 'minAmountPaise', type: 'MONEY', min: 0, max: 1_000_000_000, default: 500_000 },
    idFilter('buildingId'),
  ],
  sortWhitelist: ['overduePaise', 'daysOverdue', 'unitLabel'],
  defaultSort: { sortBy: 'overduePaise', sortDir: 'DESC' },
  rowKey: 'unitId',
  drill: [{ column: 'unitLabel', reportKey: 'finance.ageing_by_unit', params: ['unitId'] }],
  async read(i) {
    const r = await readers().billingReports.defaulters(
      i.societyId,
      {
        page: i.page,
        limit: i.limit,
        sortBy: (i.sortBy ?? 'overduePaise') as 'overduePaise' | 'daysOverdue' | 'unitLabel',
        sortDir: lower(i.sortDir),
        buildingIds: buildingScope(i),
        minDaysOverdue: n(i.params.minDaysOverdue),
        minAmountPaise: n(i.params.minAmountPaise),
      },
      opts(i),
    );
    return { rows: r.rows as unknown as Row[], total: r.total, totals: { ...r.totals } };
  },
  rowDrill: row => ({ reportKey: 'finance.ageing_by_unit', params: { unitId: row.unitId } }),
};

// ------------------------------------------------------------------ finance.ageing_by_unit
const ageing: ReportDefinition = {
  key: 'finance.ageing_by_unit',
  version: 1,
  columns: [
    col('unitLabel', 'Flat'),
    col('ownerName', 'Owner'),
    money('notDuePaise', 'Not yet due'),
    money('d1_30Paise', '1–30 days'),
    money('d31_60Paise', '31–60 days'),
    money('d61_90Paise', '61–90 days'),
    money('d91PlusPaise', '91+ days'),
    money('totalPaise', 'Total'),
    money('disputedPaise', 'Disputed'),
  ],
  filters: [idFilter('buildingId'), idFilter('unitId')],
  sortWhitelist: ['totalPaise', 'd91PlusPaise', 'unitLabel'],
  defaultSort: { sortBy: 'totalPaise', sortDir: 'DESC' },
  rowKey: 'unitId',
  drill: [{ column: 'unitLabel', route: '/billing/dues?unitId=:unitId', params: ['unitId'] }],
  async read(i) {
    const r = await readers().billingReports.ageingByUnit(
      i.societyId,
      i.dates.asOf!,
      {
        page: i.page,
        limit: i.limit,
        sortBy: (i.sortBy ?? 'totalPaise') as 'totalPaise' | 'd91PlusPaise' | 'unitLabel',
        sortDir: lower(i.sortDir),
        buildingIds: buildingScope(i),
        ...(i.params.unitId ? { unitId: n(i.params.unitId) } : {}),
      },
      opts(i),
    );
    return { rows: r.rows as unknown as Row[], total: r.total, totals: { ...r.totals } };
  },
};

// ------------------------------------------------------------------ finance.collection_summary
const collectionSummary: ReportDefinition = {
  key: 'finance.collection_summary',
  version: 1,
  columns: [
    col('group', 'Group'),
    money('billedPaise', 'Billed'),
    money('collectedPaise', 'Collected'),
    col('efficiencyPct', 'Efficiency', 'PCT'),
    money('outstandingPaise', 'Outstanding'),
    money('receivedPaise', 'Received in period'),
    money('onlinePaise', 'Online'),
    money('offlinePaise', 'Offline'),
  ],
  filters: [
    { name: 'groupBy', type: 'ENUM', enum: ['month', 'chargeHead', 'building'], default: 'month' },
    idFilter('buildingId'),
  ],
  sortWhitelist: ['group', 'billedPaise', 'collectedPaise'],
  defaultSort: { sortBy: 'group', sortDir: 'DESC' },
  rowKey: 'group',
  drill: [
    { column: 'group', reportKey: 'finance.payments_register', params: ['from', 'to'] },
    { column: 'group', reportKey: 'finance.ageing_by_unit', params: [] },
  ],
  async read(i) {
    const groupBy = (i.params.groupBy ?? 'month') as 'month' | 'chargeHead' | 'building';
    const from = i.dates.from!;
    const to = i.dates.to!;
    const groups = await allPages(1000, (page, limit) =>
      readers().billingReports.collectionSummary(
        i.societyId,
        { from, to, groupBy, sortBy: 'group', sortDir: 'asc', page, limit, buildingIds: buildingScope(i) },
        opts(i),
      ),
    );
    // "received in period" (module 12) is society-wide and by payment date: only per month and only without a building filter
    const withReceived = groupBy === 'month' && !buildingScope(i);
    const rows: Row[] = [];
    for (const g of groups) {
      const row: Row = {
        group: g.group,
        billedPaise: n(g.billedPaise),
        collectedPaise: n(g.collectedPaise),
        efficiencyPct: pctString(n(g.collectedPaise), n(g.billedPaise)),
        outstandingPaise: n(g.outstandingPaise),
        receivedPaise: null,
        onlinePaise: null,
        offlinePaise: null,
      };
      if (withReceived) {
        const m = monthRange(g.group);
        const s = await readers().paymentsReports.summary(
          i.societyId,
          m.from < from ? from : m.from,
          m.to > to ? to : m.to,
          opts(i),
        );
        const online = Object.entries(s.byMethod).reduce(
          (a, [k, v]) => a + (ONLINE_METHODS.includes(k) ? n(v) : 0),
          0,
        );
        row.receivedPaise = n(s.receivedPaise);
        row.onlinePaise = online;
        row.offlinePaise = n(s.receivedPaise) - online;
      }
      rows.push(row);
    }
    const sorted = stableSort(rows, i.sortBy, i.sortDir, 'group');
    const totals: Row = {
      billedPaise: sum(rows, 'billedPaise'),
      collectedPaise: sum(rows, 'collectedPaise'),
      efficiencyPct: pctString(sum(rows, 'collectedPaise'), sum(rows, 'billedPaise')),
      outstandingPaise: sum(rows, 'outstandingPaise'),
      receivedPaise: withReceived ? sum(rows, 'receivedPaise') : null,
      onlinePaise: withReceived ? sum(rows, 'onlinePaise') : null,
      offlinePaise: withReceived ? sum(rows, 'offlinePaise') : null,
    };
    return { rows: pageRows(sorted, i.page, i.limit), total: rows.length, totals };
  },
  rowDrill(row, i) {
    const groupBy = i.params.groupBy ?? 'month';
    if (groupBy === 'month')
      return {
        reportKey: 'finance.payments_register',
        params: monthDrillRange(String(row.group), todayOf(i)),
      };
    if (groupBy === 'chargeHead') return { reportKey: 'finance.ageing_by_unit', params: {} };
    return null;
  },
};

// ------------------------------------------------------------------ finance.payments_register
const REGISTER_SORT: Record<string, 'paymentDate' | 'amountPaise' | 'receiptNo'> = {
  paidAt: 'paymentDate',
  amountPaise: 'amountPaise',
  receiptNo: 'receiptNo',
};
const paymentsRegister: ReportDefinition = {
  key: 'finance.payments_register',
  version: 1,
  columns: [
    col('receiptNo', 'Receipt'),
    col('paidAt', 'Paid on', 'DATE'),
    col('unitLabel', 'Flat'),
    col('payerName', 'Payer'),
    col('payerMobile', 'Mobile', 'PHONE', { defaultVisible: false }),
    col('method', 'Method', 'ENUM'),
    money('amountPaise', 'Amount'),
    col('status', 'Status', 'ENUM'),
    col('referenceNo', 'Reference'),
  ],
  filters: [
    { name: 'method', type: 'ENUM', enum: PAYMENT_METHODS },
    { name: 'status', type: 'ENUM', enum: ['EFFECTIVE', 'REVERSED', 'ALL'], default: 'EFFECTIVE' },
    idFilter('unitId'),
    idFilter('buildingId'),
  ],
  sortWhitelist: ['paidAt', 'amountPaise', 'receiptNo', 'unitLabel'],
  defaultSort: { sortBy: 'paidAt', sortDir: 'DESC' },
  rowKey: 'id',
  drill: [],
  async read(i) {
    const status = String(i.params.status ?? 'EFFECTIVE');
    const statuses = status === 'EFFECTIVE' ? EFFECTIVE : status === 'REVERSED' ? TAKEN_OUT : undefined;
    const base = {
      from: i.dates.from!,
      to: i.dates.to!,
      ...(i.params.method ? { method: [String(i.params.method)] } : {}),
      ...(statuses ? { status: statuses } : {}),
      ...(i.params.unitId ? { unitId: n(i.params.unitId) } : {}),
      buildingIds: buildingScope(i),
      piiClass: i.piiClass,
    };
    const map = (r: Row): Row => ({
      id: r.id,
      receiptNo: r.receiptNo,
      paidAt: r.paymentDate,
      unitLabel: r.unitLabel,
      payerName: r.payerName,
      // module 12's register reader returns no payer phone (README section 8 Q2): the column stays null
      payerMobile: null,
      method: r.method,
      amountPaise: n(r.amountPaise),
      status: r.status,
      referenceNo: r.referenceNo ?? null,
    });
    const reg = readers().paymentsReports.register;
    let rows: Row[];
    let total: number;
    let amount: number;
    if (i.sortBy === 'unitLabel') {
      // module 12 cannot sort by flat: read every row and sort here (ties on the payment id, BR-24-8)
      const all = await allPages(1000, (page, limit) =>
        reg(i.societyId, { ...base, page, limit, sortBy: 'paymentDate', sortDir: 'asc' }, opts(i)),
      );
      const mapped = stableSort(
        all.map(r => map(r as unknown as Row)),
        'unitLabel',
        i.sortDir,
        'id',
      );
      rows = pageRows(mapped, i.page, i.limit);
      total = mapped.length;
      amount = status === 'EFFECTIVE' ? sum(mapped, 'amountPaise') : 0;
    } else {
      const r = await reg(
        i.societyId,
        {
          ...base,
          page: i.page,
          limit: i.limit,
          sortBy: REGISTER_SORT[i.sortBy ?? 'paidAt']!,
          sortDir: lower(i.sortDir),
        },
        opts(i),
      );
      rows = r.rows.map(x => map(x as unknown as Row));
      total = r.total;
      amount = status === 'EFFECTIVE' ? n(r.totals.amountPaise) : 0;
    }
    if (status === 'ALL') {
      // totals count effective payments only (5.3.1)
      const eff = await reg(
        i.societyId,
        { ...base, status: EFFECTIVE, page: 1, limit: 1, sortBy: 'paymentDate', sortDir: 'desc' },
        opts(i),
      );
      amount = n(eff.totals.amountPaise);
    }
    return { rows, total, totals: { count: total, amountPaise: amount } };
  },
};

// ------------------------------------------------------------------ finance.income_vs_expense
const incomeVsExpense: ReportDefinition = {
  key: 'finance.income_vs_expense',
  version: 1,
  columns: [
    col('month', 'Month'),
    money('openingPaise', 'Opening'),
    money('moneyInPaise', 'Money in'),
    money('moneyOutPaise', 'Money out'),
    money('netPaise', 'Net'),
    money('closingPaise', 'Closing'),
  ],
  // `fundId` of 5.3.1 is not offered: module 13 `cashBook.monthlyTotals` has no fund filter (README part notes)
  filters: [],
  sortWhitelist: ['month'],
  defaultSort: { sortBy: 'month', sortDir: 'ASC' },
  rowKey: 'month',
  drill: [{ column: 'month', reportKey: 'finance.expense_by_head', params: ['from', 'to'] }],
  async read(i) {
    const r = await readers().cashBook.monthlyTotals(i.societyId, i.dates.from!, i.dates.to!, opts(i));
    const rows: Row[] = r.rows.map(m => ({
      month: m.month,
      openingPaise: n(m.closingPaise) - n(m.inPaise) + n(m.outPaise),
      moneyInPaise: n(m.inPaise),
      moneyOutPaise: n(m.outPaise),
      netPaise: n(m.inPaise) - n(m.outPaise),
      closingPaise: n(m.closingPaise),
    }));
    const sorted = stableSort(rows, i.sortBy ?? 'month', i.sortDir, 'month');
    const totals: Row = {
      openingPaise: rows.length ? rows[0]!.openingPaise : 0,
      moneyInPaise: sum(rows, 'moneyInPaise'),
      moneyOutPaise: sum(rows, 'moneyOutPaise'),
      netPaise: sum(rows, 'netPaise'),
      closingPaise: rows.length ? rows[rows.length - 1]!.closingPaise : 0,
    };
    return { rows: pageRows(sorted, i.page, i.limit), total: rows.length, totals };
  },
  rowDrill: (row, i) => ({
    reportKey: 'finance.expense_by_head',
    params: monthDrillRange(String(row.month), todayOf(i)),
  }),
};

// ------------------------------------------------------------------ finance.expense_by_head
const expenseByHead: ReportDefinition = {
  key: 'finance.expense_by_head',
  version: 1,
  columns: [
    col('headCode', 'Code'),
    col('headName', 'Expense head'),
    col('expenseCount', 'Expenses', 'INT'),
    money('amountPaise', 'Amount'),
    col('sharePct', 'Share', 'PCT'),
  ],
  // `vendorId` of 5.3.1 is not offered: module 13 `expenseReports.byHead` has no vendor filter (README part notes)
  filters: [idFilter('fundId')],
  sortWhitelist: ['amountPaise', 'headName'],
  defaultSort: { sortBy: 'amountPaise', sortDir: 'DESC' },
  rowKey: 'headCode',
  drill: [
    // module 13's cash book filters only bank/cash accounts, so the head opens the general ledger for that account
    { column: 'headName', reportKey: 'finance.general_ledger', params: ['ledgerAccountId'] },
  ],
  async read(i) {
    const r = await readers().expenseReports.byHead(
      i.societyId,
      { from: i.dates.from!, to: i.dates.to!, ...(i.params.fundId ? { fundId: n(i.params.fundId) } : {}) },
      opts(i),
    );
    const grand = n(r.totals.amountPaise);
    const rows: Row[] = r.rows.map(h => ({
      ledgerAccountId: h.ledgerAccountId,
      headCode: h.code,
      headName: h.head,
      expenseCount: n(h.count),
      amountPaise: n(h.amountPaise),
      sharePct: pctString(n(h.amountPaise), grand),
    }));
    const sorted = stableSort(rows, i.sortBy ?? 'amountPaise', i.sortDir, 'headCode');
    return {
      rows: pageRows(sorted, i.page, i.limit),
      total: rows.length,
      totals: { expenseCount: n(r.totals.count), amountPaise: grand },
    };
  },
};

// ------------------------------------------------------------------ finance.fund_statement
const fundStatement: ReportDefinition = {
  key: 'finance.fund_statement',
  version: 1,
  columns: [
    col('entryDate', 'Date', 'DATE'),
    col('voucherNo', 'Voucher'),
    col('narration', 'Narration'),
    money('inPaise', 'In'),
    money('outPaise', 'Out'),
    money('balancePaise', 'Balance'),
  ],
  filters: [idFilter('fundId', true)],
  sortWhitelist: [],
  defaultSort: null,
  rowKey: 'entryDate',
  drill: [],
  async read(i) {
    const r = await readers().accountReports.fundStatement(
      i.societyId,
      n(i.params.fundId),
      i.dates.from!,
      i.dates.to!,
      opts(i),
    );
    // fixed order: entry date, then voucher (module 13 returns the lines in that order)
    const rows: Row[] = r.rows.map(l => ({
      entryDate: l.date,
      voucherNo: l.voucherNo,
      narration: l.narration,
      inPaise: n(l.inPaise),
      outPaise: n(l.outPaise),
      balancePaise: n(l.runningPaise),
    }));
    return {
      rows: pageRows(rows, i.page, i.limit),
      total: rows.length,
      totals: {
        openingPaise: n(r.totals.openingPaise),
        inPaise: sum(rows, 'inPaise'),
        outPaise: sum(rows, 'outPaise'),
        closingPaise: n(r.totals.closingPaise),
      },
    };
  },
};

// ------------------------------------------------------------------ finance.collections_progress
const PROGRESS_SORT: Record<string, 'title' | 'percent' | 'collectedPaise'> = {
  title: 'title',
  pct: 'percent',
  collectedPaise: 'collectedPaise',
};
const collectionsProgress: ReportDefinition = {
  key: 'finance.collections_progress',
  version: 1,
  columns: [
    col('title', 'Collection'),
    col('kind', 'Kind', 'ENUM'),
    col('mandatory', 'Mandatory'),
    money('targetPaise', 'Target'),
    money('collectedPaise', 'Collected'),
    col('pct', 'Collected %', 'PCT'),
    col('flatsPaid', 'Flats paid', 'INT'),
    col('flatsTotal', 'Flats', 'INT'),
    money('spentPaise', 'Spent'),
  ],
  filters: [{ name: 'status', type: 'ENUM', enum: ['PUBLISHED', 'CLOSED', 'ALL'], default: 'PUBLISHED' }],
  sortWhitelist: ['title', 'pct', 'collectedPaise'],
  defaultSort: { sortBy: 'title', sortDir: 'ASC' },
  rowKey: 'id',
  drill: [],
  async read(i) {
    const status = String(i.params.status ?? 'PUBLISHED');
    const r = await readers().paymentsReports.collectionProgress(
      i.societyId,
      {
        ...(status === 'ALL' ? {} : { status: [status] }),
        page: i.page,
        limit: i.limit,
        sortBy: PROGRESS_SORT[i.sortBy ?? 'title']!,
        sortDir: lower(i.sortDir),
        buildingIds: buildingScope(i),
      },
      opts(i),
    );
    const rows: Row[] = [];
    for (const c of r.rows) {
      // spent = POSTED expenses linked to the collection (module 13 `expenseReports.byHead` with `collectionId`, all dates)
      const spent = await readers().expenseReports.byHead(
        i.societyId,
        { from: '2000-01-01', to: '9999-12-31', collectionId: c.id },
        opts(i),
      );
      rows.push({
        id: c.id,
        title: c.title,
        kind: c.kind,
        mandatory: c.isMandatory ? 'Yes' : 'No',
        targetPaise: n(c.targetPaise),
        collectedPaise: n(c.collectedPaise),
        pct: pctString(n(c.collectedPaise), n(c.targetPaise)),
        flatsPaid: n(c.paidCount),
        flatsTotal: n(c.requestCount),
        spentPaise: n(spent.totals.amountPaise),
      });
    }
    return {
      rows,
      total: r.total,
      totals: {
        targetPaise: n(r.totals.targetPaise),
        collectedPaise: n(r.totals.collectedPaise),
        pct: pctString(n(r.totals.collectedPaise), n(r.totals.targetPaise)),
      },
    };
  },
};

// ------------------------------------------------------------------ finance.vendor_payments_tds
const vendorTds: ReportDefinition = {
  key: 'finance.vendor_payments_tds',
  version: 1,
  columns: [
    col('vendorName', 'Vendor'),
    col('panMasked', 'PAN'),
    col('section', 'Section'),
    col('billCount', 'Bills', 'INT'),
    money('taxableValuePaise', 'Taxable value'),
    money('gstPaise', 'GST'),
    money('billedPaise', 'Billed'),
    money('tdsDeductedPaise', 'TDS deducted'),
    money('paidPaise', 'Paid'),
    money('outstandingPaise', 'Outstanding'),
  ],
  filters: [
    idFilter('vendorId'),
    { name: 'section', type: 'ENUM', enum: ['194C', '194J', 'ALL'], default: 'ALL' },
  ],
  sortWhitelist: ['vendorName', 'paidPaise', 'tdsDeductedPaise'],
  defaultSort: { sortBy: 'vendorName', sortDir: 'ASC' },
  rowKey: 'rowId',
  drill: [],
  async read(i) {
    const section = String(i.params.section ?? 'ALL');
    const all = await allPages(500, (page, limit) =>
      readers().vendorReports.paymentsAndTds(
        i.societyId,
        {
          from: i.dates.from!,
          to: i.dates.to!,
          ...(i.params.vendorId ? { vendorId: n(i.params.vendorId) } : {}),
          ...(section === 'ALL' ? {} : { tdsSection: section as '194C' | '194J' }),
          page,
          limit,
          sortBy: 'vendorName',
          sortDir: 'asc',
          buildingIds: i.buildingIds,
        },
        opts(i),
      ),
    );
    const rows: Row[] = all.map(v => {
      const billed = n(v.billedPaise);
      const taxable = n(v.taxableValuePaise);
      const tds = n(v.tdsDeductedPaise);
      const paid = n(v.paidPaise);
      return {
        rowId: `${v.vendorId}:${v.tdsSection}`,
        vendorId: v.vendorId,
        vendorName: v.vendorName,
        // 13: PAN shown as its last four characters only
        panMasked: v.pan ? maskPan(v.pan) : null,
        section: v.tdsSection,
        billCount: n(v.billCount),
        taxableValuePaise: taxable,
        gstPaise: billed - taxable,
        billedPaise: billed,
        tdsDeductedPaise: tds,
        paidPaise: paid,
        outstandingPaise: billed - tds - paid,
      };
    });
    const sorted = stableSort(rows, i.sortBy ?? 'vendorName', i.sortDir, 'rowId');
    const totals: Row = {};
    for (const k of [
      'billCount',
      'taxableValuePaise',
      'gstPaise',
      'billedPaise',
      'tdsDeductedPaise',
      'paidPaise',
      'outstandingPaise',
    ])
      totals[k] = sum(rows, k);
    return { rows: pageRows(sorted, i.page, i.limit), total: rows.length, totals };
  },
};

// ------------------------------------------------------------------ delegated module 13 statutory reports (5.3.1 "Delegated")
type M13Report =
  | 'trial-balance'
  | 'income-expenditure'
  | 'balance-sheet'
  | 'general-ledger'
  | 'receipts-payments'
  | 'gst-summary'
  | 'tds-register';
const LEVEL: FilterDef = { name: 'level', type: 'INT', min: 1, max: 4 };
const ZERO: FilterDef = { name: 'includeZero', type: 'BOOL' };
const FUND = idFilter('fundId');
const ACCOUNT_TYPE = col('accountType', 'Type', 'ENUM');

/**
 * The runner calls `accountReports.run(societyId, report, query)` with module 13's query fields (8.19). Rows keep module 13's shape and
 * totals are module 13's `{ debitPaise, creditPaise }`. Only `finance.general_ledger` is paged by module 13 (page size = run `limit`);
 * the others are read whole and paged here, so totals always cover every row.
 */
function delegated(
  key: string,
  report: M13Report,
  columns: ColumnDef[],
  filters: FilterDef[],
  rowKey: string,
): ReportDefinition {
  return {
    key,
    version: 1,
    columns,
    filters,
    sortWhitelist: [],
    defaultSort: null,
    rowKey,
    drill: [],
    async read(i): Promise<ReadResult> {
      const query: Record<string, unknown> = {};
      if (i.dates.asOf) query.asOf = i.dates.asOf;
      if (i.dates.from) query.from = i.dates.from;
      if (i.dates.to) query.to = i.dates.to;
      for (const f of filters)
        if (i.params[f.name] !== null && i.params[f.name] !== undefined) query[f.name] = i.params[f.name];
      const paged = report === 'general-ledger';
      if (paged) {
        query.page = i.page;
        query.limit = i.limit;
      }
      const r = await readers().accountReports.run(i.societyId, report, query, opts(i));
      const rows = r.rows as Row[];
      return {
        rows: paged ? rows : pageRows(rows, i.page, i.limit),
        total: paged ? r.total : rows.length,
        totals: { ...(r.totals ?? {}) },
      };
    },
  };
}

const delegatedReports: ReportDefinition[] = [
  delegated(
    'finance.trial_balance',
    'trial-balance',
    [
      col('code', 'Code'),
      col('name', 'Account'),
      ACCOUNT_TYPE,
      money('debitPaise', 'Debit'),
      money('creditPaise', 'Credit'),
    ],
    [FUND, LEVEL, ZERO],
    'code',
  ),
  delegated(
    'finance.income_expenditure',
    'income-expenditure',
    [
      col('section', 'Section', 'ENUM'),
      col('code', 'Code'),
      col('name', 'Account'),
      money('amountPaise', 'Amount'),
    ],
    [FUND, LEVEL, ZERO],
    'code',
  ),
  delegated(
    'finance.balance_sheet',
    'balance-sheet',
    [
      col('section', 'Section', 'ENUM'),
      col('code', 'Code'),
      col('name', 'Account'),
      money('amountPaise', 'Amount'),
    ],
    [LEVEL, ZERO],
    'code',
  ),
  delegated(
    'finance.receipts_payments',
    'receipts-payments',
    [
      col('side', 'Side', 'ENUM'),
      col('code', 'Code'),
      col('name', 'Account'),
      money('amountPaise', 'Amount'),
    ],
    [],
    'code',
  ),
  delegated(
    'finance.general_ledger',
    'general-ledger',
    [
      col('date', 'Date', 'DATE'),
      col('voucherNo', 'Voucher'),
      col('voucherType', 'Type', 'ENUM'),
      col('narration', 'Narration'),
      col('accountCode', 'Account'),
      col('lineNarration', 'Line narration', 'TEXT', { defaultVisible: false }),
      money('debitPaise', 'Debit'),
      money('creditPaise', 'Credit'),
      money('runningPaise', 'Balance'),
    ],
    [idFilter('ledgerAccountId', true), FUND],
    'entryId',
  ),
  delegated(
    'finance.gst_summary',
    'gst-summary',
    [
      col('month', 'Month'),
      money('outputCgstPaise', 'Output CGST'),
      money('outputSgstPaise', 'Output SGST'),
      money('outputIgstPaise', 'Output IGST'),
      money('outputTotalPaise', 'Output total'),
      money('inputCreditPaise', 'Input credit'),
      money('netPayablePaise', 'Net payable'),
    ],
    [],
    'month',
  ),
  delegated(
    'finance.tds_register',
    'tds-register',
    [
      col('date', 'Date', 'DATE'),
      col('voucherNo', 'Voucher'),
      col('payee', 'Payee'),
      col('tdsSection', 'Section'),
      money('grossAmountPaise', 'Gross amount'),
      money('deductedPaise', 'Deducted'),
      money('depositedPaise', 'Deposited'),
      col('challanNo', 'Challan'),
    ],
    [],
    'date',
  ),
];

export const FINANCE_DEFINITIONS: readonly ReportDefinition[] = [
  defaulters,
  ageing,
  collectionSummary,
  paymentsRegister,
  incomeVsExpense,
  expenseByHead,
  fundStatement,
  collectionsProgress,
  vendorTds,
  ...delegatedReports,
];
for (const def of FINANCE_DEFINITIONS) registerReport(def);
