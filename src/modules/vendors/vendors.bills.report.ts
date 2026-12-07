import { QueryTypes } from 'sequelize';
import { sequelize } from '../../models';
import { ValidationError } from '../../utils/errors';
import { expenseReports, ReadTimeoutError } from '../accounts/accounts.public';
import { daysBetween, isYmd } from './vendors.time';
import type { VendorPaymentsTdsQuery, VendorPaymentsTdsResult } from './vendors.types';

/**
 * Part 21.3: `vendorReports.paymentsAndTds` (8.10, module 24 report `finance.vendor_payments_tds`). Read only. Vendor rows: bills with `billDate`
 * in `[from, to]` and status APPROVED, PARTIALLY_PAID or PAID, grouped by vendor and TDS section. `depositsBySection` is society level (never
 * filtered by vendor): deposits come from module 13 `expenseReports.tdsDeposited`; "deducted" = the TDS of those bills (all vendors, booked to
 * 2140 at approval) plus the TDS module 13 deducted on its own expenses, so pending = deducted − deposited. Never returns bank fields.
 * `replica` is accepted (no replica yet); `buildingIds` is ignored. A read slower than `deadlineMs` throws module 13's `ReadTimeoutError`.
 */
const TIMEOUT_CODES = new Set([3024, 1317, 1969]);
const PAID_STATUSES = ['APPROVED', 'PARTIALLY_PAID', 'PAID'];
const SORT: Record<VendorPaymentsTdsQuery['sortBy'], string> = {
  vendorName: 'vendorName',
  billedPaise: 'billedPaise',
  paidPaise: 'paidPaise',
  tdsPaise: 'tdsDeductedPaise',
};
const n = (x: unknown): number => Number(x ?? 0);

export async function paymentsAndTds(
  societyId: number,
  q: VendorPaymentsTdsQuery,
  opts: { deadlineMs: number; replica?: boolean },
): Promise<VendorPaymentsTdsResult> {
  if (!isYmd(q.from) || !isYmd(q.to) || q.to < q.from || daysBetween(q.from, q.to) > 366)
    throw new ValidationError([
      { field: 'to', message: '`to` must be on or after `from` and within 366 days' },
    ]);
  const page = Math.max(1, Math.floor(q.page || 1));
  const limit = Math.min(500, Math.max(1, Math.floor(q.limit || 20)));
  const started = Date.now();
  const deadline = Math.max(1, Math.floor(opts.deadlineMs));
  const check = () => {
    if (Date.now() - started >= deadline) throw new ReadTimeoutError(deadline);
  };
  const read = async <T extends object>(sql: string, replacements: Record<string, unknown>): Promise<T[]> => {
    try {
      const rows = await sequelize.query<T>(
        sql.replace(/^\s*SELECT\b/i, `SELECT /*+ MAX_EXECUTION_TIME(${deadline}) */`),
        {
          replacements,
          type: QueryTypes.SELECT,
        },
      );
      check();
      return rows;
    } catch (err) {
      const e = err as { original?: { errno?: number }; parent?: { errno?: number } };
      if (TIMEOUT_CODES.has(Number(e?.original?.errno ?? e?.parent?.errno)))
        throw new ReadTimeoutError(deadline);
      throw err;
    }
  };

  const base = {
    societyId,
    from: q.from,
    to: q.to,
    statuses: PAID_STATUSES,
    vendorId: q.vendorId ?? null,
    section: q.tdsSection ?? null,
  };
  const filter = `b.societyId = :societyId AND b.billDate BETWEEN :from AND :to AND b.status IN (:statuses)
    ${q.vendorId ? 'AND b.vendorId = :vendorId' : ''} ${q.tdsSection ? 'AND b.tdsSection = :section' : ''}`;
  const grouped = `SELECT b.vendorId, v.vendorCode, COALESCE(v.tradeName, v.legalName) AS vendorName, v.pan, b.tdsSection,
      COUNT(*) AS billCount, SUM(b.taxableValuePaise) AS taxableValuePaise, SUM(b.totalPaise) AS billedPaise,
      SUM(b.paidPaise) AS paidPaise, SUM(b.tdsPaise) AS tdsDeductedPaise
    FROM vendor_bills b JOIN vendors v ON v.id = b.vendorId
    WHERE ${filter}
    GROUP BY b.vendorId, v.vendorCode, v.tradeName, v.legalName, v.pan, b.tdsSection`;
  const dir = q.sortDir === 'desc' ? 'DESC' : 'ASC';
  const rows = await read<Record<string, unknown>>(
    `SELECT * FROM (${grouped}) g ORDER BY ${SORT[q.sortBy] ?? 'vendorName'} ${dir}, vendorId ASC, tdsSection ASC LIMIT :limit OFFSET :offset`,
    { ...base, limit, offset: (page - 1) * limit },
  );
  const [agg] = await read<{ total: string; billed: string | null; paid: string | null; tds: string | null }>(
    `SELECT COUNT(*) AS total, SUM(billedPaise) AS billed, SUM(paidPaise) AS paid, SUM(tdsDeductedPaise) AS tds FROM (${grouped}) g`,
    base,
  );

  // society level, by section (the same whichever vendor filter is used)
  const billTds = await read<{ tdsSection: string; tds: string | null }>(
    `SELECT b.tdsSection, SUM(b.tdsPaise) AS tds FROM vendor_bills b
      WHERE b.societyId = :societyId AND b.billDate BETWEEN :from AND :to AND b.status IN (:statuses) AND b.tdsSection <> 'NONE'
      GROUP BY b.tdsSection`,
    { societyId, from: q.from, to: q.to, statuses: PAID_STATUSES },
  );
  const left = Math.max(1, deadline - (Date.now() - started));
  const m13 = await expenseReports.tdsDeposited(
    societyId,
    { from: q.from, to: q.to, page: 1, limit: 100 },
    { deadlineMs: left, replica: opts.replica },
  );
  check();
  const sections = new Map<string, { tdsSection: string; deductedPaise: number; depositedPaise: number }>();
  const slot = (s: string) => {
    let r = sections.get(s);
    if (!r) sections.set(s, (r = { tdsSection: s, deductedPaise: 0, depositedPaise: 0 }));
    return r;
  };
  for (const r of billTds) slot(r.tdsSection).deductedPaise += n(r.tds);
  for (const r of m13.rows) {
    const s = slot(r.tdsSection);
    s.deductedPaise += n(r.deductedPaise);
    s.depositedPaise += n(r.depositedPaise);
  }
  const depositsBySection = [...sections.values()]
    .sort((a, b) => (a.tdsSection < b.tdsSection ? -1 : 1))
    .map(s => ({ ...s, pendingDepositPaise: s.deductedPaise - s.depositedPaise }));

  return {
    rows: rows.map(r => ({
      vendorId: n(r.vendorId),
      vendorCode: String(r.vendorCode),
      vendorName: String(r.vendorName),
      pan: (r.pan as string | null) ?? null,
      tdsSection: String(r.tdsSection),
      billCount: n(r.billCount),
      taxableValuePaise: n(r.taxableValuePaise),
      billedPaise: n(r.billedPaise),
      paidPaise: n(r.paidPaise),
      tdsDeductedPaise: n(r.tdsDeductedPaise),
    })),
    total: n(agg?.total),
    totals: { billedPaise: n(agg?.billed), paidPaise: n(agg?.paid), tdsDeductedPaise: n(agg?.tds) },
    depositsBySection,
  };
}
