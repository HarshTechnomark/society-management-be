import { z } from 'zod';
import { ValidationError } from '../../utils/errors';
import { selectRows } from './governance.shared';
import { MEETING_STATUSES, MEETING_TYPES, POLL_KINDS, POLL_STATUSES } from './governance.constants';
import type { ReadOpts } from './governance.types';

/**
 * Part 22.5: module 24 report feeds (8.30 `governanceReports.meetings|polls`). Read-only, one society, paged (`opts.page` from 1, `opts.limit`
 * 1–500, default 1 / 50), newest first. Counts and statuses only: never a voter, a choice or an option counter (option and candidate counts
 * are read through the poll / election results routes under their visibility rules).
 *
 * `q` (all optional, unknown keys rejected with `400 VALIDATION_FAILED`):
 * - meetings: `from`, `to` (`YYYY-MM-DD`, on `scheduledStartAt`), `financialYear` (`2026-27`), `meetingType`, `status`;
 * - polls: `from`, `to` (on `opensAt`), `pollKind`, `status`.
 *
 * Meeting row: `id, meetingNo, meetingType, title, scheduledStartAt, status, financialYear, minutesStatus, minutesApprovedAt, invitees,
 * present, quorumRequired, quorumReached, resolutionsPassed, resolutionsFailed, actionItemsOpen, actionItemsDone`.
 * Poll row: `id, title, pollKind, audience, voteBasis, isAnonymous, status, opensAt, closesAt, eligibleCount, ballotsCast, turnoutPercent
 * ("62.50" or null), outcome, integrityStatus, meetingId`.
 */
type Rows = { rows: object[]; total: number };

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const meetingsQ = z
  .object({
    from: ymd.optional(),
    to: ymd.optional(),
    financialYear: z
      .string()
      .regex(/^\d{4}-\d{2}$/)
      .optional(),
    meetingType: z.enum(MEETING_TYPES).optional(),
    status: z.enum(MEETING_STATUSES).optional(),
  })
  .strict();
const pollsQ = z
  .object({
    from: ymd.optional(),
    to: ymd.optional(),
    pollKind: z.enum(POLL_KINDS).optional(),
    status: z.enum(POLL_STATUSES).optional(),
  })
  .strict();

function parse<T>(schema: z.ZodType<T>, q: object): T {
  const r = schema.safeParse(q ?? {});
  if (!r.success)
    throw new ValidationError(
      r.error.issues.map(i => ({ field: i.path.join('.') || 'q', message: i.message })),
    );
  return r.data;
}
function paging(opts: ReadOpts): { limit: number; offset: number } {
  const limit = Math.min(500, Math.max(1, Math.floor(Number(opts?.limit ?? 50)) || 50));
  const page = Math.max(1, Math.floor(Number(opts?.page ?? 1)) || 1);
  return { limit, offset: (page - 1) * limit };
}
const iso = (d: Date | string | null): string | null => (d ? new Date(d).toISOString() : null);
const nn = (v: unknown): number => Number(v ?? 0);

async function meetings(societyId: number, q: object, opts: ReadOpts): Promise<Rows> {
  const f = parse(meetingsQ, q);
  const { limit, offset } = paging(opts);
  const where = [
    'm.societyId = :societyId',
    'm.deletedAt IS NULL',
    f.from ? 'm.scheduledStartAt >= :from' : '',
    f.to ? 'm.scheduledStartAt < DATE_ADD(:to, INTERVAL 1 DAY)' : '',
    f.financialYear ? 'm.financialYear = :financialYear' : '',
    f.meetingType ? 'm.meetingType = :meetingType' : '',
    f.status ? 'm.status = :status' : '',
  ]
    .filter(Boolean)
    .join(' AND ');
  const rep = { societyId, ...f };
  const [{ total }] = await selectRows<{ total: number }>(
    `SELECT COUNT(*) AS total FROM meetings m WHERE ${where}`,
    rep,
  );
  const rows = await selectRows<Record<string, unknown>>(
    `SELECT m.id, m.meetingNo, m.meetingType, m.title, m.scheduledStartAt, m.status, m.financialYear, m.minutesStatus, m.minutesApprovedAt,
            m.quorumRequired, m.quorumReachedAt,
            (SELECT COUNT(*) FROM meeting_attendees a WHERE a.meetingId = m.id) AS invitees,
            (SELECT COUNT(*) FROM meeting_attendees a WHERE a.meetingId = m.id AND a.attendance = 'PRESENT') AS present,
            (SELECT COUNT(*) FROM resolutions r WHERE r.meetingId = m.id AND r.status = 'PASSED') AS resolutionsPassed,
            (SELECT COUNT(*) FROM resolutions r WHERE r.meetingId = m.id AND r.status = 'FAILED') AS resolutionsFailed,
            (SELECT COUNT(*) FROM agenda_items i WHERE i.meetingId = m.id AND i.kind = 'ACTION' AND i.deletedAt IS NULL
               AND i.actionStatus IN ('OPEN','IN_PROGRESS')) AS actionItemsOpen,
            (SELECT COUNT(*) FROM agenda_items i WHERE i.meetingId = m.id AND i.kind = 'ACTION' AND i.deletedAt IS NULL
               AND i.actionStatus = 'DONE') AS actionItemsDone
       FROM meetings m WHERE ${where}
      ORDER BY m.scheduledStartAt DESC, m.id DESC LIMIT ${limit} OFFSET ${offset}`,
    rep,
  );
  return {
    total: nn(total),
    rows: rows.map(r => ({
      id: nn(r.id),
      meetingNo: r.meetingNo ?? null,
      meetingType: r.meetingType,
      title: r.title,
      scheduledStartAt: iso(r.scheduledStartAt as Date),
      status: r.status,
      financialYear: r.financialYear,
      minutesStatus: r.minutesStatus,
      minutesApprovedAt: iso(r.minutesApprovedAt as Date | null),
      invitees: nn(r.invitees),
      present: nn(r.present),
      quorumRequired: r.quorumRequired === null ? null : nn(r.quorumRequired),
      quorumReached: r.quorumReachedAt !== null,
      resolutionsPassed: nn(r.resolutionsPassed),
      resolutionsFailed: nn(r.resolutionsFailed),
      actionItemsOpen: nn(r.actionItemsOpen),
      actionItemsDone: nn(r.actionItemsDone),
    })),
  };
}

async function polls(societyId: number, q: object, opts: ReadOpts): Promise<Rows> {
  const f = parse(pollsQ, q);
  const { limit, offset } = paging(opts);
  const where = [
    'p.societyId = :societyId',
    'p.deletedAt IS NULL',
    f.from ? 'p.opensAt >= :from' : '',
    f.to ? 'p.opensAt < DATE_ADD(:to, INTERVAL 1 DAY)' : '',
    f.pollKind ? 'p.pollKind = :pollKind' : '',
    f.status ? 'p.status = :status' : '',
  ]
    .filter(Boolean)
    .join(' AND ');
  const rep = { societyId, ...f };
  const [{ total }] = await selectRows<{ total: number }>(
    `SELECT COUNT(*) AS total FROM polls p WHERE ${where}`,
    rep,
  );
  const rows = await selectRows<Record<string, unknown>>(
    `SELECT p.id, p.title, p.pollKind, p.audience, p.voteBasis, p.isAnonymous, p.status, p.opensAt, p.closesAt, p.eligibleCount,
            p.ballotsCast, p.outcome, p.integrityStatus, p.meetingId
       FROM polls p WHERE ${where}
      ORDER BY p.opensAt DESC, p.id DESC LIMIT ${limit} OFFSET ${offset}`,
    rep,
  );
  return {
    total: nn(total),
    rows: rows.map(r => {
      const eligible = r.eligibleCount === null ? null : nn(r.eligibleCount);
      const cast = nn(r.ballotsCast);
      return {
        id: nn(r.id),
        title: r.title,
        pollKind: r.pollKind,
        audience: r.audience,
        voteBasis: r.voteBasis,
        isAnonymous: Boolean(nn(r.isAnonymous)),
        status: r.status,
        opensAt: iso(r.opensAt as Date | null),
        closesAt: iso(r.closesAt as Date | null),
        eligibleCount: eligible,
        ballotsCast: cast,
        turnoutPercent: eligible ? ((cast * 100) / eligible).toFixed(2) : null,
        outcome: r.outcome ?? null,
        integrityStatus: r.integrityStatus,
        meetingId: r.meetingId === null ? null : nn(r.meetingId),
      };
    }),
  };
}

export const governanceReportsImpl = { meetings, polls };
