import type { z } from 'zod';
import type { Ctx } from '../../types/context';
import { myRowOf, n } from './governance.meetings.core';
import type * as s from './governance.meetings.validation';
import { myVoterUnits } from './governance.roll';
import { ForbiddenError } from '../../utils/errors';
import { PERM } from './governance.constants';
import {
  electionNotFound,
  pollNotFound,
  selectRows,
  societyIdOf,
  todayOf,
  userIdOf,
} from './governance.shared';
import type { Page } from './governance.types';

/**
 * People pickers of part 22.1 (README 3.1).
 *
 * - `GET /me/governance/people` (`pickPeople`): who the caller may name as a proxy holder or an election sponsor. Never the caller.
 *   MEETING_PROXY: voting invitees of the meeting of another flat. POLL_PROXY / ELECTION_PROXY: people who may cast for an ELIGIBLE row of
 *   the roll (BR-22-45), not of the caller's flats. ELECTION_SPONSOR: people who may cast for an ELIGIBLE election roll row, not the
 *   returning officer. `404` (the module's code) when the meeting / poll / election is not visible to the caller.
 * - `GET /governance/people` (`memberPicker`): the admin twin (see its comment): MEETING_INVITEE only.
 */
type I<T extends z.ZodTypeAny> = z.infer<T>;
export interface PickedPerson {
  userId: number;
  name: string;
  /** The flat the person is picked for (the lowest-labelled one when several); null for a member without a flat. */
  unitId: number | null;
  unitLabel: string | null;
}
const like = (q?: string) => (q ? `%${q.replace(/[\\%_]/g, c => `\\${c}`)}%` : '%');

/** `label \0 id` (MIN picks the lowest label) back to `{ unitId, unitLabel }`. */
const unitOfKey = (k: string | null): { unitId: number | null; unitLabel: string | null } => {
  if (!k) return { unitId: null, unitLabel: null };
  const i = k.lastIndexOf('\u0000');
  return { unitId: Number(k.slice(i + 1)) || null, unitLabel: k.slice(0, i) };
};

/** Active link conditions of `ur` / `r` (BR-22-45: who may cast for a UNIT row today). */
const CASTER_JOIN = `JOIN unit_residents ur ON ur.unitId = v.unitId AND ur.societyId = v.societyId AND ur.canLogin = 1
        AND ur.fromDate <= :today AND (ur.toDate IS NULL OR ur.toDate >= :today)
        AND (ur.relation IN ('OWNER','CO_OWNER') OR (v.eligibleAs = 'TENANT' AND ur.relation = 'TENANT'))
      JOIN residents r ON r.id = ur.residentId AND r.deletedAt IS NULL AND r.status = 'ACTIVE' AND r.userId IS NOT NULL`;

/** People who may cast for an ELIGIBLE row of a roll table (`poll_votes` / `election_votes`). */
async function rollPeople(
  table: 'poll_votes' | 'election_votes',
  refCol: 'pollId' | 'electionId',
  refId: number,
  o: {
    me: number;
    excludeUnits: number[];
    excludeUser: number | null;
    q?: string;
    limit: number;
    today: string;
  },
): Promise<PickedPerson[]> {
  const rows = await selectRows<{
    userId: number | string;
    name: string | null;
    unitLabel: string | null;
    unitKey: string | null;
  }>(
    `SELECT p.userId, MIN(p.name) AS name, MIN(p.unitLabel) AS unitLabel,
            MIN(CONCAT(COALESCE(p.unitLabel, ''), CHAR(0), p.unitId)) AS unitKey FROM (
        SELECT v.userId, COALESCE(NULLIF(u.name, ''), 'Member') AS name, un.label AS unitLabel, v.unitId
          FROM ${table} v JOIN users u ON u.id = v.userId LEFT JOIN units un ON un.id = v.unitId
         WHERE v.${refCol} = :refId AND v.state = 'ELIGIBLE' AND v.userId IS NOT NULL
        UNION ALL
        SELECT r.userId, COALESCE(NULLIF(u.name, ''), r.name) AS name, un.label AS unitLabel, v.unitId
          FROM ${table} v ${CASTER_JOIN}
          JOIN users u ON u.id = r.userId JOIN units un ON un.id = v.unitId
         WHERE v.${refCol} = :refId AND v.state = 'ELIGIBLE' AND v.userId IS NULL
      ) p
      WHERE p.userId <> :me AND p.userId <> :excludeUser AND (p.unitId IS NULL OR p.unitId NOT IN (:excludeUnits)) AND p.name LIKE :q
      GROUP BY p.userId ORDER BY name, p.userId LIMIT :limit`,
    {
      refId,
      me: o.me,
      excludeUser: o.excludeUser ?? 0,
      excludeUnits: o.excludeUnits.length ? o.excludeUnits : [0],
      q: like(o.q),
      limit: o.limit,
      today: o.today,
    },
  );
  return rows.map(r => ({
    userId: Number(r.userId),
    name: r.name ?? 'Member',
    unitId: unitOfKey(r.unitKey).unitId,
    unitLabel: r.unitLabel,
  }));
}

/** The caller is on the roll: a MEMBER row of theirs, or a UNIT row of a flat they may cast for. */
async function onRoll(
  table: 'poll_votes' | 'election_votes',
  refCol: 'pollId' | 'electionId',
  refId: number,
  me: number,
  units: { unitId: number; relation: string }[],
): Promise<boolean> {
  const owned = units.filter(u => u.relation !== 'TENANT').map(u => u.unitId);
  const rented = units.filter(u => u.relation === 'TENANT').map(u => u.unitId);
  const [row] = await selectRows<{ id: number }>(
    `SELECT v.id FROM ${table} v WHERE v.${refCol} = :refId AND (v.userId = :me
       OR (v.userId IS NULL AND (v.unitId IN (:owned) OR (v.eligibleAs = 'TENANT' AND v.unitId IN (:rented))))) LIMIT 1`,
    { refId, me, owned: owned.length ? owned : [0], rented: rented.length ? rented : [0] },
  );
  return !!row;
}

export async function pickPeople(ctx: Ctx, q: I<typeof s.peoplePicker>): Promise<PickedPerson[]> {
  const societyId = societyIdOf(ctx);
  const me = userIdOf(ctx) ?? 0;
  const today = todayOf(ctx);
  if (q.purpose === 'MEETING_PROXY') {
    const { m, me: mine } = await myRowOf(ctx, q.refId);
    const rows = await selectRows<{
      userId: number | string;
      name: string;
      unitId: number | string | null;
      unitLabel: string | null;
    }>(
      `SELECT a.userId, a.personName AS name, a.unitId, un.label AS unitLabel FROM meeting_attendees a LEFT JOIN units un ON un.id = a.unitId
        WHERE a.meetingId = :meetingId AND a.hasVote = 1 AND a.userId <> :me AND a.personName LIKE :q
          AND (:myUnit = 0 OR a.unitId IS NULL OR a.unitId <> :myUnit)
        ORDER BY a.personName, a.id LIMIT :limit`,
      { meetingId: n(m.id), me, q: like(q.q), myUnit: mine.unitId ? n(mine.unitId) : 0, limit: q.limit },
    );
    return rows.map(r => ({
      userId: Number(r.userId),
      name: r.name,
      unitId: r.unitId === null ? null : Number(r.unitId),
      unitLabel: r.unitLabel,
    }));
  }
  const units = await myVoterUnits(societyId, me, today);
  const myUnits = units.map(u => u.unitId);
  if (q.purpose === 'POLL_PROXY') {
    const [poll] = await selectRows<{ id: number }>(
      `SELECT id FROM polls WHERE id = :id AND societyId = :societyId AND deletedAt IS NULL AND status <> 'DRAFT'`,
      { id: q.refId, societyId },
    );
    if (!poll || !(await onRoll('poll_votes', 'pollId', q.refId, me, units))) throw pollNotFound();
    return rollPeople('poll_votes', 'pollId', q.refId, {
      me,
      excludeUnits: myUnits,
      excludeUser: null,
      q: q.q,
      limit: q.limit,
      today,
    });
  }
  const [election] = await selectRows<{ id: number; returningOfficerUserId: number | string }>(
    `SELECT id, returningOfficerUserId FROM elections WHERE id = :id AND societyId = :societyId AND status <> 'DRAFT'`,
    { id: q.refId, societyId },
  );
  if (!election) throw electionNotFound();
  if (q.purpose === 'ELECTION_PROXY') {
    if (!(await onRoll('election_votes', 'electionId', q.refId, me, units))) throw electionNotFound();
    return rollPeople('election_votes', 'electionId', q.refId, {
      me,
      excludeUnits: myUnits,
      excludeUser: null,
      q: q.q,
      limit: q.limit,
      today,
    });
  }
  return rollPeople('election_votes', 'electionId', q.refId, {
    me,
    excludeUnits: [],
    excludeUser: Number(election.returningOfficerUserId),
    q: q.q,
    limit: q.limit,
    today,
  });
}

/**
 * Admin twin (`GET /governance/people`, README 3.1), paged.
 * - MEETING_INVITEE (default): ACTIVE society members (invitees, presenters, action-item owners), never gate or work logins (guards,
 *   maintenance staff, vendors: browser test bug 12); needs `governance.meetings.create` or
 *   `.edit` (else `403 PERMISSION_DENIED`); `meetingId` leaves out people already invited. Rows carry `roleKey`, `roleName`.
 * Paper-nomination sponsors are picked with `GET /elections/:id/sponsors` (22.4), not here.
 */
export async function memberPicker(
  ctx: Ctx,
  q: I<typeof s.memberPicker>,
): Promise<Page<PickedPerson & { roleKey: string | null; roleName: string | null }>> {
  const societyId = societyIdOf(ctx);
  const has = (p: string) => !!ctx.permissions?.has(p);
  if (!has(PERM.meetingsCreate) && !has(PERM.meetingsEdit))
    throw new ForbiddenError('PERMISSION_DENIED', 'You do not have permission to do this');
  const params = {
    societyId,
    q: like(q.q),
    meetingId: q.meetingId ?? 0,
    today: todayOf(ctx),
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  };
  const from = `FROM society_members sm
       JOIN users u ON u.id = sm.userId
       JOIN roles ro ON ro.id = sm.roleId
      WHERE sm.societyId = :societyId AND sm.status = 'ACTIVE' AND COALESCE(u.name, '') LIKE :q
        AND ro.scope NOT IN ('gate', 'work')
        AND (:meetingId = 0 OR sm.userId NOT IN (SELECT userId FROM meeting_attendees WHERE meetingId = :meetingId))`;
  const [count] = await selectRows<{ n: number | string }>(
    `SELECT COUNT(DISTINCT sm.userId) AS n ${from}`,
    params,
  );
  const rows = await selectRows<{
    userId: number | string;
    name: string | null;
    roleKey: string;
    roleName: string;
    unitKey: string | null;
  }>(
    `SELECT sm.userId, MIN(u.name) AS name, MIN(ro.key) AS roleKey, MIN(ro.name) AS roleName,
            (SELECT MIN(CONCAT(un.label, CHAR(0), un.id)) FROM residents r
               JOIN unit_residents ur ON ur.residentId = r.id AND ur.fromDate <= :today AND (ur.toDate IS NULL OR ur.toDate >= :today)
               JOIN units un ON un.id = ur.unitId
              WHERE r.userId = sm.userId AND r.societyId = :societyId AND r.deletedAt IS NULL) AS unitKey
       ${from}
      GROUP BY sm.userId ORDER BY name, sm.userId LIMIT :limit OFFSET :offset`,
    params,
  );
  const total = Number(count?.n ?? 0);
  return {
    data: rows.map(r => ({
      userId: Number(r.userId),
      name: r.name ?? 'Member',
      ...unitOfKey(r.unitKey),
      roleKey: r.roleKey,
      roleName: r.roleName,
    })),
    pagination: { page: q.page, limit: q.limit, total, totalPages: Math.ceil(total / q.limit) },
  };
}
