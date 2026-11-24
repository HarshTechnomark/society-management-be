import { QueryTypes } from 'sequelize';
import { sequelize } from '../../models';
import { ValidationError } from '../../utils/errors';
import { APPROVED_VIA, type DecisionSource } from './gate.constants';
import { maskMobile } from './gate.crypto';
import { addDaysToDate } from './gate.rules';

/**
 * Module 24 report readers of 8.15 (`gateReports.visitorLog`, `gateReports.incidents`, `gateStats.daily`; part 17.4). Read-only, scoped by the
 * caller's `societyId`, no audit. `deadlineMs` aborts the query (`MAX_EXECUTION_TIME` hint and a timer; an already expired deadline throws at once)
 * with `ReadTimeoutError`; `replica` is accepted (there is no replica yet). Dates are society time (IST).
 */
export class ReadTimeoutError extends Error {
  constructor(public readonly deadlineMs: number) {
    super(`Report read exceeded ${deadlineMs} ms`);
    this.name = 'ReadTimeoutError';
  }
}
export type ReadOpts = { deadlineMs: number; replica?: boolean };
export type ListQ = {
  page: number;
  limit: number;
  sortBy: string;
  sortDir: 'asc' | 'desc';
  buildingIds?: number[];
  from?: string;
  to?: string;
  piiClass?: 'masked' | 'unmasked';
};

const IST = 'INTERVAL 330 MINUTE';
const YMD = /^\d{4}-\d{2}-\d{2}$/;
const TIMEOUT_ERRNO = new Set([3024, 1317, 1969]);

/** Runs a SELECT within the deadline. */
async function select<T extends object>(sql: string, replacements: unknown[], opts: ReadOpts): Promise<T[]> {
  const ms = Math.floor(Number(opts.deadlineMs));
  if (!Number.isFinite(ms) || ms <= 0) throw new ReadTimeoutError(opts.deadlineMs);
  const hinted = sql.replace(/^\s*SELECT/i, `SELECT /*+ MAX_EXECUTION_TIME(${ms}) */`);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      sequelize.query<T>(hinted, { replacements, type: QueryTypes.SELECT }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ReadTimeoutError(ms)), ms);
      }),
    ]);
  } catch (err) {
    const e = err as { original?: { errno?: number }; parent?: { errno?: number } };
    if (TIMEOUT_ERRNO.has(Number(e?.original?.errno ?? e?.parent?.errno))) throw new ReadTimeoutError(ms);
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function checkQ(q: ListQ, sorts: Record<string, string>): { order: string; dir: string } {
  const errors = [];
  if (!Number.isInteger(q.page) || q.page < 1) errors.push({ field: 'page', message: '1 or more' });
  if (!Number.isInteger(q.limit) || q.limit < 1 || q.limit > 1000)
    errors.push({ field: 'limit', message: '1 to 1000' });
  if (!(q.sortBy in sorts))
    errors.push({ field: 'sortBy', message: `One of ${Object.keys(sorts).join(', ')}` });
  if (q.sortDir !== 'asc' && q.sortDir !== 'desc') errors.push({ field: 'sortDir', message: 'asc or desc' });
  if (q.from && !YMD.test(q.from)) errors.push({ field: 'from', message: 'YYYY-MM-DD' });
  if (q.to && !YMD.test(q.to)) errors.push({ field: 'to', message: 'YYYY-MM-DD' });
  if (q.buildingIds && !q.buildingIds.every(b => Number.isInteger(b) && b > 0))
    errors.push({ field: 'buildingIds', message: 'Positive ids' });
  if (errors.length) throw new ValidationError(errors);
  return { order: sorts[q.sortBy]!, dir: q.sortDir.toUpperCase() };
}
const iso = (d: Date | string | null): string | null => (d ? new Date(d).toISOString() : null);

// ------------------------------------------------------------------ visitor log
export async function visitorLogReport(
  societyId: number,
  q: ListQ & { visitorType?: string; status?: string; unitId?: number },
  opts: ReadOpts,
) {
  const { order, dir } = checkQ(q, {
    date: 'e.createdAt',
    visitorName: 'v.name',
    unitLabel: 'u.label',
    status: 'e.status',
  });
  const where = ['e.societyId = ?'];
  const args: unknown[] = [societyId];
  if (q.from) {
    where.push(`DATE(e.createdAt + ${IST}) >= ?`);
    args.push(q.from);
  }
  if (q.to) {
    where.push(`DATE(e.createdAt + ${IST}) <= ?`);
    args.push(q.to);
  }
  if (q.visitorType) {
    where.push('e.visitorType = ?');
    args.push(q.visitorType);
  }
  if (q.status) {
    where.push('e.status = ?');
    args.push(q.status);
  }
  if (q.unitId) {
    where.push('e.unitId = ?');
    args.push(q.unitId);
  }
  if (q.buildingIds) {
    if (!q.buildingIds.length) return { rows: [], total: 0, totals: { byType: {} } };
    where.push(`u.buildingId IN (${q.buildingIds.map(() => '?').join(',')})`);
    args.push(...q.buildingIds);
  }
  const from = `FROM visitor_entries e JOIN visitors v ON v.id = e.visitorId LEFT JOIN units u ON u.id = e.unitId
    LEFT JOIN location_nodes g ON g.id = e.entryGateNodeId WHERE ${where.join(' AND ')}`;
  const rows = await select<Record<string, unknown>>(
    `SELECT e.id, e.createdAt, v.name, v.mobile, v.anonymisedAt, e.visitorType, u.label AS unitLabel, g.name AS gate,
      e.checkedInAt, e.checkedOutAt, e.status, e.decisionSource, e.guestCount, e.vehicleNumber
     ${from} ORDER BY ${order} ${dir}, e.id ${dir} LIMIT ? OFFSET ?`,
    [...args, q.limit, (q.page - 1) * q.limit],
    opts,
  );
  const byType = await select<{ visitorType: string; n: number }>(
    `SELECT e.visitorType, COUNT(*) AS n ${from} GROUP BY e.visitorType`,
    args,
    opts,
  );
  const unmasked = q.piiClass === 'unmasked';
  return {
    rows: rows.map(r => {
      const anon = !!r.anonymisedAt;
      const mobile = anon || !r.mobile ? null : unmasked ? String(r.mobile) : maskMobile(String(r.mobile));
      const created = new Date(r.createdAt as string);
      return {
        entryId: Number(r.id),
        date: new Date(created.getTime() + 330 * 60_000).toISOString().slice(0, 10),
        visitorName: anon ? 'Anonymised visitor' : String(r.name),
        mobile,
        visitorType: String(r.visitorType),
        unitLabel: (r.unitLabel as string | null) ?? null,
        gate: (r.gate as string | null) ?? null,
        checkedInAt: iso(r.checkedInAt as string | null),
        checkedOutAt: iso(r.checkedOutAt as string | null),
        status: String(r.status),
        approvedVia: r.decisionSource ? (APPROVED_VIA[r.decisionSource as DecisionSource] ?? null) : null,
        guestCount: Number(r.guestCount),
        vehicleNumber: (r.vehicleNumber as string | null) ?? null,
      };
    }),
    total: byType.reduce((a, b) => a + Number(b.n), 0),
    totals: { byType: Object.fromEntries(byType.map(b => [b.visitorType, Number(b.n)])) },
  };
}

// ------------------------------------------------------------------ incidents
export async function incidentsReport(
  societyId: number,
  q: ListQ & { severity?: string; category?: string; status?: string },
  opts: ReadOpts,
) {
  const { order, dir } = checkQ(q, {
    occurredAt: 'i.occurredAt',
    severity: "FIELD(i.severity,'LOW','MEDIUM','HIGH','CRITICAL')",
    status: "FIELD(i.status,'OPEN','UNDER_REVIEW','ACTION_TAKEN','CLOSED')",
  });
  const where = ['i.societyId = ?'];
  const args: unknown[] = [societyId];
  if (q.from) {
    where.push(`DATE(i.occurredAt + ${IST}) >= ?`);
    args.push(q.from);
  }
  if (q.to) {
    where.push(`DATE(i.occurredAt + ${IST}) <= ?`);
    args.push(q.to);
  }
  for (const k of ['severity', 'category', 'status'] as const)
    if (q[k]) {
      where.push(`i.${k} = ?`);
      args.push(q[k]);
    }
  if (q.buildingIds) {
    if (!q.buildingIds.length) return { rows: [], total: 0, totals: { bySeverity: {} } };
    // an incident belongs to a building when one of its involved units is there
    where.push(
      `EXISTS (SELECT 1 FROM units bu WHERE bu.societyId = i.societyId AND bu.buildingId IN (${q.buildingIds
        .map(() => '?')
        .join(',')}) AND JSON_CONTAINS(i.involvedUnitIds, CAST(bu.id AS JSON)))`,
    );
    args.push(...q.buildingIds);
  }
  const from = `FROM security_incidents i LEFT JOIN location_nodes n ON n.id = i.locationNodeId WHERE ${where.join(' AND ')}`;
  const rows = await select<Record<string, unknown>>(
    `SELECT i.id, i.occurredAt, i.title, i.category, i.severity, i.status, n.name AS nodeName, i.locationText, i.source, i.closedAt
     ${from} ORDER BY ${order} ${dir}, i.occurredAt DESC, i.id DESC LIMIT ? OFFSET ?`,
    [...args, q.limit, (q.page - 1) * q.limit],
    opts,
  );
  const bySeverity = await select<{ severity: string; n: number }>(
    `SELECT i.severity, COUNT(*) AS n ${from} GROUP BY i.severity`,
    args,
    opts,
  );
  return {
    rows: rows.map(r => ({
      incidentId: Number(r.id),
      occurredAt: iso(r.occurredAt as string)!,
      title: String(r.title),
      category: String(r.category),
      severity: String(r.severity),
      status: String(r.status),
      location: ((r.nodeName ?? r.locationText) as string | null) ?? null,
      source: String(r.source),
      closedAt: iso(r.closedAt as string | null),
    })),
    total: bySeverity.reduce((a, b) => a + Number(b.n), 0),
    totals: { bySeverity: Object.fromEntries(bySeverity.map(b => [b.severity, Number(b.n)])) },
  };
}

// ------------------------------------------------------------------ daily stats
export interface GateDailyStat {
  date: string;
  entries: number;
  byType: Record<string, number>;
  deliveries: number;
  sos: number;
  incidents: number;
  patrolScanPct: number | null;
}
/** One row per society date from `from` to `to` (inclusive, at most 366 days). */
export async function dailyStats(societyId: number, from: string, to: string): Promise<GateDailyStat[]> {
  if (!YMD.test(from) || !YMD.test(to) || from > to || addDaysToDate(from, 366) < to)
    throw new ValidationError([{ field: 'from', message: 'YYYY-MM-DD, from ≤ to, at most 366 days' }]);
  const opts: ReadOpts = { deadlineMs: 30_000 };
  const day = (col: string) => `DATE_FORMAT(${col} + ${IST}, '%Y-%m-%d')`;
  const range = (col: string) => `${day(col)} BETWEEN ? AND ?`;
  const args = [societyId, from, to];
  const entries = await select<{ d: string; t: string; n: number }>(
    `SELECT ${day('createdAt')} AS d, visitorType AS t, COUNT(*) AS n FROM visitor_entries
     WHERE societyId = ? AND ${range('createdAt')} GROUP BY d, t`,
    args,
    opts,
  );
  const counts = async (table: string, col: string) =>
    new Map(
      (
        await select<{ d: string; n: number }>(
          `SELECT ${day(col)} AS d, COUNT(*) AS n FROM ${table} WHERE societyId = ? AND ${range(col)} GROUP BY d`,
          args,
          opts,
        )
      ).map(r => [String(r.d).slice(0, 10), Number(r.n)]),
    );
  const deliveries = await counts('deliveries', 'receivedAt');
  const sos = await counts('sos_alerts', 'createdAt');
  const incidents = await counts('security_incidents', 'occurredAt');
  const patrol = new Map(
    (
      await select<{ d: string; v: number; e: number }>(
        `SELECT ${day('scheduledStart')} AS d, SUM(validScanCount) AS v, SUM(expectedCount) AS e FROM patrol_rounds
         WHERE societyId = ? AND ${range('scheduledStart')} GROUP BY d`,
        args,
        opts,
      )
    ).map(r => [
      String(r.d).slice(0, 10),
      Number(r.e) > 0 ? Math.round((Number(r.v) / Number(r.e)) * 1000) / 10 : null,
    ]),
  );
  const byDay = new Map<string, Record<string, number>>();
  for (const e of entries) {
    const d = String(e.d).slice(0, 10);
    const m = byDay.get(d) ?? {};
    m[e.t] = Number(e.n);
    byDay.set(d, m);
  }
  const out: GateDailyStat[] = [];
  for (let d = from; d <= to; d = addDaysToDate(d, 1)) {
    const byType = byDay.get(d) ?? {};
    out.push({
      date: d,
      entries: Object.values(byType).reduce((a, b) => a + b, 0),
      byType,
      deliveries: deliveries.get(d) ?? 0,
      sos: sos.get(d) ?? 0,
      incidents: incidents.get(d) ?? 0,
      patrolScanPct: patrol.get(d) ?? null,
    });
  }
  return out;
}
