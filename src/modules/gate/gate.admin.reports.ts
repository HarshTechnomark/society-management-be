import { QueryTypes } from 'sequelize';
import { sequelize } from '../../models';
import { ValidationError } from '../../utils/errors';
import { VISITOR_TYPES, type DecisionSource } from './gate.constants';
import { maskMobile } from './gate.crypto';
import { addDaysToDate, localToUtc } from './gate.rules';
import { approvedVia } from './gate.admin.shared';

/**
 * Module 24 readers of part 17.3 (8.15 `gateReports.visitorLog`, `gateStats.daily`). Read-only, scoped by `societyId`, no audit. The deadline is enforced
 * in the database with `MAX_EXECUTION_TIME` and on the wall clock between queries; an expired deadline throws `ReadTimeoutError` before any query.
 */
export class ReadTimeoutError extends Error {
  constructor(public readonly deadlineMs: number) {
    super(`Gate report read exceeded ${deadlineMs} ms`);
    this.name = 'ReadTimeoutError';
  }
}
export type ReadOpts = { deadlineMs: number; replica?: boolean };

const TIMEOUT_CODES = new Set([3024, 1317, 1969]);
const isTimeout = (err: unknown): boolean => {
  const e = err as { original?: { errno?: number }; parent?: { errno?: number }; errno?: number };
  return TIMEOUT_CODES.has(Number(e?.original?.errno ?? e?.parent?.errno ?? e?.errno));
};

/** A deadline clock for one reader call. */
export function deadline(opts: ReadOpts) {
  const started = Date.now();
  const left = () => opts.deadlineMs - (Date.now() - started);
  const check = () => {
    if (!(opts.deadlineMs > 0) || left() <= 0) throw new ReadTimeoutError(opts.deadlineMs);
  };
  check();
  return {
    check,
    async query<T extends object>(sql: string, replacements: unknown[]): Promise<T[]> {
      check();
      const text = sql.replace(
        /^\s*SELECT\b/i,
        `SELECT /*+ MAX_EXECUTION_TIME(${Math.max(1, Math.floor(left()))}) */`,
      );
      try {
        const rows = await sequelize.query<T>(text, { replacements, type: QueryTypes.SELECT });
        check();
        return rows;
      } catch (err) {
        if (isTimeout(err)) throw new ReadTimeoutError(opts.deadlineMs);
        throw err;
      }
    },
  };
}

const IST_SQL = (col: string) => `DATE_FORMAT(DATE_ADD(${col}, INTERVAL 330 MINUTE), '%Y-%m-%d')`;
const YMD = /^\d{4}-\d{2}-\d{2}$/;
const bad = (field: string, message: string) => new ValidationError([{ field, message }]);

export interface VisitorLogQuery {
  page: number;
  limit: number;
  sortBy: string;
  sortDir: 'asc' | 'desc';
  buildingIds?: number[];
  from?: string;
  to?: string;
  piiClass?: 'masked' | 'unmasked';
  visitorType?: string;
  status?: string;
  unitId?: number;
}
export interface VisitorLogRow {
  entryId: number;
  date: string;
  visitorName: string;
  mobile: string | null;
  visitorType: string;
  unitLabel: string | null;
  gate: string | null;
  checkedInAt: string | null;
  checkedOutAt: string | null;
  status: string;
  approvedVia: string | null;
  guestCount: number;
  vehicleNumber: string | null;
}

const LOG_SORT: Record<string, string> = {
  date: 'e.createdAt',
  visitorName: 'v.name',
  unitLabel: 'u.label',
  status: 'e.status',
};
const iso = (v: unknown): string | null => (v ? new Date(v as string).toISOString() : null);

/** 8.15 `gateReports.visitorLog`. */
export async function visitorLog(
  societyId: number,
  q: VisitorLogQuery,
  opts: ReadOpts,
): Promise<{ rows: VisitorLogRow[]; total: number; totals: { byType: Record<string, number> } }> {
  const d = deadline(opts);
  if (!Number.isInteger(q.limit) || q.limit < 1 || q.limit > 1000) throw bad('limit', '1 to 1000');
  if (!Number.isInteger(q.page) || q.page < 1) throw bad('page', 'At least 1');
  const sortCol = LOG_SORT[q.sortBy ?? 'date'];
  if (!sortCol) throw bad('sortBy', `One of ${Object.keys(LOG_SORT).join(', ')}`);
  const dir = q.sortDir === 'asc' ? 'ASC' : 'DESC';
  const where: string[] = ['e.societyId = ?'];
  const params: unknown[] = [societyId];
  if (q.from) {
    if (!YMD.test(q.from)) throw bad('from', 'Use YYYY-MM-DD');
    where.push('e.createdAt >= ?');
    params.push(localToUtc(q.from, '00:00'));
  }
  if (q.to) {
    if (!YMD.test(q.to)) throw bad('to', 'Use YYYY-MM-DD');
    where.push('e.createdAt < ?');
    params.push(localToUtc(addDaysToDate(q.to, 1), '00:00'));
  }
  if (q.visitorType) {
    where.push('e.visitorType = ?');
    params.push(q.visitorType);
  }
  if (q.status) {
    where.push('e.status = ?');
    params.push(q.status);
  }
  if (q.unitId) {
    where.push('e.unitId = ?');
    params.push(q.unitId);
  }
  if (q.buildingIds) {
    if (!q.buildingIds.length) where.push('1 = 0');
    else {
      where.push('u.buildingId IN (?)');
      params.push(q.buildingIds);
    }
  }
  const from = `FROM visitor_entries e
      JOIN visitors v ON v.id = e.visitorId
      LEFT JOIN units u ON u.id = e.unitId
      LEFT JOIN location_nodes g ON g.id = e.entryGateNodeId
     WHERE ${where.join(' AND ')}`;
  const rows = await d.query<Record<string, unknown>>(
    `SELECT e.id, e.createdAt, e.visitorType, e.status, e.decisionSource, e.guestCount, e.vehicleNumber, e.checkedInAt,
            e.checkedOutAt, ${IST_SQL('e.createdAt')} AS localDate, v.name AS visitorName, v.mobile, v.anonymisedAt,
            u.label AS unitLabel, g.name AS gateName
       ${from}
      ORDER BY ${sortCol} ${dir}, e.id ${dir}
      LIMIT ? OFFSET ?`,
    [...params, q.limit, (q.page - 1) * q.limit],
  );
  const counts = await d.query<{ visitorType: string; n: string }>(
    `SELECT e.visitorType, COUNT(*) AS n ${from} GROUP BY e.visitorType`,
    params,
  );
  const byType: Record<string, number> = Object.fromEntries(VISITOR_TYPES.map(t => [t, 0]));
  for (const c of counts) byType[c.visitorType] = Number(c.n);
  const unmasked = q.piiClass === 'unmasked';
  return {
    rows: rows.map(r => {
      const anonymised = !!r.anonymisedAt;
      const mobile = (r.mobile as string | null) ?? null;
      const localDate =
        r.localDate instanceof Date
          ? r.localDate.toISOString().slice(0, 10)
          : String(r.localDate).slice(0, 10);
      return {
        entryId: Number(r.id),
        date: localDate,
        visitorName: anonymised ? 'Anonymised visitor' : String(r.visitorName),
        mobile: anonymised || !mobile ? null : unmasked ? mobile : maskMobile(mobile),
        visitorType: String(r.visitorType),
        unitLabel: (r.unitLabel as string | null) ?? null,
        gate: (r.gateName as string | null) ?? null,
        checkedInAt: iso(r.checkedInAt),
        checkedOutAt: iso(r.checkedOutAt),
        status: String(r.status),
        approvedVia: approvedVia(r.decisionSource as DecisionSource | null),
        guestCount: Number(r.guestCount),
        vehicleNumber: (r.vehicleNumber as string | null) ?? null,
      };
    }),
    total: Object.values(byType).reduce((a, b) => a + b, 0),
    totals: { byType },
  };
}

export interface DailyRow {
  date: string;
  entries: number;
  byType: Record<string, number>;
  deliveries: number;
  sos: number;
  incidents: number;
  patrolScanPct: number | null;
}

/** 8.15 `gateStats.daily`: one row per society date in `[from, to]` (at most 366 days). Entries exclude CANCELLED. */
export async function daily(societyId: number, from: string, to: string): Promise<DailyRow[]> {
  if (!YMD.test(from)) throw bad('from', 'Use YYYY-MM-DD');
  if (!YMD.test(to)) throw bad('to', 'Use YYYY-MM-DD');
  if (to < from) throw bad('from', '`from` must not be after `to`');
  const days: string[] = [];
  for (let x = from; x <= to && days.length <= 366; x = addDaysToDate(x, 1)) days.push(x);
  if (days.length > 366) throw bad('to', 'At most 366 days');
  const start = localToUtc(from, '00:00');
  const end = localToUtc(addDaysToDate(to, 1), '00:00');
  const q = <T extends object>(sql: string) =>
    sequelize.query<T>(sql, { replacements: [societyId, start, end], type: QueryTypes.SELECT });
  const day = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
  const entries = await q<{ d: unknown; visitorType: string; n: string }>(
    `SELECT ${IST_SQL('createdAt')} AS d, visitorType, COUNT(*) AS n FROM visitor_entries
      WHERE societyId = ? AND createdAt >= ? AND createdAt < ? AND status <> 'CANCELLED' GROUP BY d, visitorType`,
  );
  const deliveries = await q<{ d: unknown; n: string }>(
    `SELECT ${IST_SQL('receivedAt')} AS d, COUNT(*) AS n FROM deliveries
      WHERE societyId = ? AND receivedAt >= ? AND receivedAt < ? GROUP BY d`,
  );
  const sos = await q<{ d: unknown; n: string }>(
    `SELECT ${IST_SQL('createdAt')} AS d, COUNT(*) AS n FROM sos_alerts
      WHERE societyId = ? AND createdAt >= ? AND createdAt < ? GROUP BY d`,
  );
  const incidents = await q<{ d: unknown; n: string }>(
    `SELECT ${IST_SQL('occurredAt')} AS d, COUNT(*) AS n FROM security_incidents
      WHERE societyId = ? AND occurredAt >= ? AND occurredAt < ? GROUP BY d`,
  );
  const patrol = await q<{ d: unknown; valid: string; expected: string }>(
    `SELECT ${IST_SQL('scheduledStart')} AS d, SUM(validScanCount) AS valid, SUM(expectedCount) AS expected FROM patrol_rounds
      WHERE societyId = ? AND scheduledStart >= ? AND scheduledStart < ? AND status <> 'SCHEDULED' GROUP BY d`,
  );
  const rows = new Map<string, DailyRow>(
    days.map(d => [
      d,
      {
        date: d,
        entries: 0,
        byType: Object.fromEntries(VISITOR_TYPES.map(t => [t, 0])),
        deliveries: 0,
        sos: 0,
        incidents: 0,
        patrolScanPct: null,
      },
    ]),
  );
  for (const e of entries) {
    const r = rows.get(day(e.d));
    if (!r) continue;
    r.entries += Number(e.n);
    r.byType[e.visitorType] = (r.byType[e.visitorType] ?? 0) + Number(e.n);
  }
  for (const x of deliveries) {
    const r = rows.get(day(x.d));
    if (r) r.deliveries = Number(x.n);
  }
  for (const x of sos) {
    const r = rows.get(day(x.d));
    if (r) r.sos = Number(x.n);
  }
  for (const x of incidents) {
    const r = rows.get(day(x.d));
    if (r) r.incidents = Number(x.n);
  }
  for (const x of patrol) {
    const r = rows.get(day(x.d));
    const exp = Number(x.expected ?? 0);
    if (r && exp > 0) r.patrolScanPct = Math.round((100 * Number(x.valid ?? 0)) / exp);
  }
  return [...rows.values()];
}
