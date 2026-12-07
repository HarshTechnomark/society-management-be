import type { Transaction } from 'sequelize';
import { committee } from '../committee/committee.public';
import type { CountBasis, EligibleAs, IneligibleReason, PollAudience } from './governance.constants';
import { rollHashOf } from './governance.rules';
import { selectRows } from './governance.shared';

/**
 * Voter roll builder (BR-22-44..46, BR-22-58), shared by polls (22.3, frozen when the poll opens) and elections (22.4, frozen at announce;
 * officer refresh). It only READS and returns rows; the part inserts them into `poll_votes` / `election_votes`.
 *
 * - Active link: `fromDate <= today AND (toDate IS NULL OR toDate >= today)`, resident ACTIVE and not deleted, unit ACTIVE.
 * - Qualifying link: OWNER / CO_OWNER; TENANT too when `audience = RESIDENTS` and `tenantsMayVote`.
 * - UNIT basis: one row per unit with a qualifying link, `voterKey = 'U' + unitId`, `userId` null, `eligibleAs` OWNER when the unit has an
 *   owner link, else TENANT. `NO_LOGIN` when no qualifying link of the unit has a login (`canLogin` and a `userId`).
 * - MEMBER basis: one row per person with a login and a qualifying link, `voterKey = 'P' + userId`, `unitId` = their first such unit.
 *   People without a login cannot be keyed and are left out (they cannot vote online anyway; README Q8).
 * - COMMITTEE: seated members of the current term (module 10), MEMBER basis, `eligibleAs` COMMITTEE; no dues rule.
 * - Dues (`duesCleared`): balance of the unit (Σ debit − Σ credit, the formula of module 11 `unitLedger.balance`, read in one grouped query)
 *   above `maxDuesPaise` → `INELIGIBLE` `DUES`; MEMBER basis: any qualifying OWNED unit of the person above the limit.
 */
export interface RollSpec {
  audience: PollAudience;
  voteBasis: CountBasis;
  tenantsMayVote: boolean;
  buildingIds?: number[] | null;
  duesCleared?: boolean;
  maxDuesPaise?: number;
  /** Society-local `YYYY-MM-DD`. */
  today: string;
}
export interface RollRow {
  voterKey: string;
  unitId: number | null;
  userId: number | null;
  eligibleAs: EligibleAs;
  state: 'ELIGIBLE' | 'INELIGIBLE';
  ineligibleReason: IneligibleReason | null;
}
export interface BuiltRoll {
  rows: RollRow[];
  /** BR-22-46: SHA-256 of the sorted voter keys (all rows, eligible or not). */
  rollHash: string;
  eligibleCount: number;
  ineligible: { DUES: number; NO_LOGIN: number };
}

interface LinkRow {
  unitId: number | string;
  relation: 'OWNER' | 'CO_OWNER' | 'TENANT';
  userId: number | string | null;
  canLogin: number | boolean;
}

/** Active qualifying links of the society, optionally limited to buildings. */
export async function activeVoterLinks(
  societyId: number,
  o: { relations: string[]; today: string; buildingIds?: number[] | null },
  t?: Transaction,
): Promise<LinkRow[]> {
  const byBuilding = o.buildingIds?.length ? 'AND u.buildingId IN (:buildingIds)' : '';
  return selectRows<LinkRow>(
    `SELECT ur.unitId, ur.relation, r.userId, ur.canLogin
       FROM unit_residents ur
       JOIN residents r ON r.id = ur.residentId AND r.deletedAt IS NULL AND r.status = 'ACTIVE'
       JOIN units u ON u.id = ur.unitId AND u.status = 'ACTIVE'
      WHERE ur.societyId = :societyId AND ur.relation IN (:relations)
        AND ur.fromDate <= :today AND (ur.toDate IS NULL OR ur.toDate >= :today) ${byBuilding}
      ORDER BY ur.unitId, ur.id`,
    { societyId, relations: o.relations, today: o.today, buildingIds: o.buildingIds ?? [] },
    t,
  );
}

/** Dues per unit (positive = dues). */
async function unitBalances(
  societyId: number,
  unitIds: number[],
  t?: Transaction,
): Promise<Map<number, number>> {
  if (!unitIds.length) return new Map();
  const rows = await selectRows<{ unitId: number | string; balance: number | string }>(
    `SELECT unitId, COALESCE(SUM(debitPaise), 0) - COALESCE(SUM(creditPaise), 0) AS balance
       FROM unit_ledger_entries WHERE societyId = :societyId AND unitId IN (:unitIds) GROUP BY unitId`,
    { societyId, unitIds },
    t,
  );
  return new Map(rows.map(r => [Number(r.unitId), Number(r.balance)]));
}

const hasLogin = (l: LinkRow) => !!l.userId && (l.canLogin === true || Number(l.canLogin) === 1);
const isOwner = (l: LinkRow) => l.relation === 'OWNER' || l.relation === 'CO_OWNER';

export async function buildRoll(societyId: number, spec: RollSpec, t?: Transaction): Promise<BuiltRoll> {
  const rows: RollRow[] = [];
  if (spec.audience === 'COMMITTEE') {
    for (const userId of await committee.listSeatedUserIds(societyId))
      rows.push({
        voterKey: `P${userId}`,
        unitId: null,
        userId,
        eligibleAs: 'COMMITTEE',
        state: 'ELIGIBLE',
        ineligibleReason: null,
      });
    return finish(rows);
  }
  const relations = [
    'OWNER',
    'CO_OWNER',
    ...(spec.audience === 'RESIDENTS' && spec.tenantsMayVote ? ['TENANT'] : []),
  ];
  const links = await activeVoterLinks(
    societyId,
    { relations, today: spec.today, buildingIds: spec.buildingIds },
    t,
  );
  const unitIds = [...new Set(links.map(l => Number(l.unitId)))];
  const balances = spec.duesCleared ? await unitBalances(societyId, unitIds, t) : new Map<number, number>();
  const max = spec.maxDuesPaise ?? 0;
  const inDues = (unitId: number) => !!spec.duesCleared && (balances.get(unitId) ?? 0) > max;

  if (spec.voteBasis === 'UNIT') {
    const byUnit = new Map<number, LinkRow[]>();
    for (const l of links) byUnit.set(Number(l.unitId), [...(byUnit.get(Number(l.unitId)) ?? []), l]);
    for (const [unitId, ls] of byUnit) {
      const eligibleAs: EligibleAs = ls.some(isOwner) ? 'OWNER' : 'TENANT';
      // a tenant may cast for the unit only when the row is TENANT (BR-22-45), so a login must exist among the links that may cast
      const casters = eligibleAs === 'OWNER' ? ls.filter(isOwner) : ls;
      const reason: IneligibleReason | null = !casters.some(hasLogin)
        ? 'NO_LOGIN'
        : inDues(unitId)
          ? 'DUES'
          : null;
      rows.push({
        voterKey: `U${unitId}`,
        unitId,
        userId: null,
        eligibleAs,
        state: reason ? 'INELIGIBLE' : 'ELIGIBLE',
        ineligibleReason: reason,
      });
    }
    return finish(rows);
  }
  const byPerson = new Map<number, LinkRow[]>();
  for (const l of links.filter(hasLogin))
    byPerson.set(Number(l.userId), [...(byPerson.get(Number(l.userId)) ?? []), l]);
  for (const [userId, ls] of byPerson) {
    const owned = ls.filter(isOwner);
    const eligibleAs: EligibleAs = owned.length ? 'OWNER' : 'TENANT';
    const dues = owned.some(l => inDues(Number(l.unitId)));
    rows.push({
      voterKey: `P${userId}`,
      unitId: Number((owned[0] ?? ls[0])!.unitId),
      userId,
      eligibleAs,
      state: dues ? 'INELIGIBLE' : 'ELIGIBLE',
      ineligibleReason: dues ? 'DUES' : null,
    });
  }
  return finish(rows);
}

function finish(rows: RollRow[]): BuiltRoll {
  rows.sort((a, b) => (a.voterKey < b.voterKey ? -1 : a.voterKey > b.voterKey ? 1 : 0));
  return {
    rows,
    rollHash: rollHashOf(rows.map(r => r.voterKey)),
    eligibleCount: rows.filter(r => r.state === 'ELIGIBLE').length,
    ineligible: {
      DUES: rows.filter(r => r.ineligibleReason === 'DUES').length,
      NO_LOGIN: rows.filter(r => r.ineligibleReason === 'NO_LOGIN').length,
    },
  };
}

/**
 * BR-22-45: the user ids that may cast for a UNIT row now (active OWNER / CO_OWNER links with a login; TENANT links too when the row is
 * TENANT). Used by the casting transaction and by "my polls / my elections".
 */
export async function castersOfUnit(
  societyId: number,
  unitId: number,
  eligibleAs: EligibleAs,
  today: string,
  t?: Transaction,
): Promise<number[]> {
  const relations = eligibleAs === 'TENANT' ? ['OWNER', 'CO_OWNER', 'TENANT'] : ['OWNER', 'CO_OWNER'];
  const rows = await selectRows<{ userId: number | string }>(
    `SELECT DISTINCT r.userId FROM unit_residents ur
       JOIN residents r ON r.id = ur.residentId AND r.deletedAt IS NULL AND r.status = 'ACTIVE'
      WHERE ur.societyId = :societyId AND ur.unitId = :unitId AND ur.relation IN (:relations) AND ur.canLogin = 1
        AND r.userId IS NOT NULL AND ur.fromDate <= :today AND (ur.toDate IS NULL OR ur.toDate >= :today)`,
    { societyId, unitId, relations, today },
    t,
  );
  return rows.map(r => Number(r.userId));
}
/** Units the user may cast for today (the "my polls" lookup): `{ unitId, relation }` of active qualifying links. */
export async function myVoterUnits(
  societyId: number,
  userId: number,
  today: string,
  t?: Transaction,
): Promise<{ unitId: number; relation: 'OWNER' | 'CO_OWNER' | 'TENANT' }[]> {
  const rows = await selectRows<{ unitId: number | string; relation: 'OWNER' | 'CO_OWNER' | 'TENANT' }>(
    `SELECT ur.unitId, ur.relation FROM unit_residents ur
       JOIN residents r ON r.id = ur.residentId AND r.deletedAt IS NULL AND r.status = 'ACTIVE'
      WHERE ur.societyId = :societyId AND r.userId = :userId AND ur.canLogin = 1 AND ur.relation IN ('OWNER','CO_OWNER','TENANT')
        AND ur.fromDate <= :today AND (ur.toDate IS NULL OR ur.toDate >= :today)`,
    { societyId, userId, today },
    t,
  );
  return rows.map(r => ({ unitId: Number(r.unitId), relation: r.relation }));
}
