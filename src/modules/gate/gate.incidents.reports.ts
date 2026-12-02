import { QueryTypes } from 'sequelize';
import { sequelize } from '../../models';
import { ValidationError } from '../../utils/errors';
import { ReadTimeoutError } from './gate.admin.reports';

/**
 * Module 24 incidents reader of 8.15 (`gateReports.incidents`, part 17.4; the visitor log and daily stats are part 17.3). Read-only, scoped by the
 * caller's `societyId`, no audit. `deadlineMs` aborts the query (`MAX_EXECUTION_TIME` hint and a timer; an already expired deadline throws at once)
 * with `ReadTimeoutError`; `replica` is accepted (there is no replica yet). Dates are society time (IST).
 */
// one error class for every 8.15 reader, so module 24 can catch it with a single `instanceof` (defined with the 17.3 readers)
export { ReadTimeoutError };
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
