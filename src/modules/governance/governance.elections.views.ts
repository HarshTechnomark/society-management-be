import { Op, type Transaction, type WhereOptions } from 'sequelize';
import { Election, ElectionCandidate, ElectionVote, Unit, User } from '../../models';
import type { Ctx } from '../../types/context';
import { governanceSettings, selectRows, societyIdOf, todayOf, tzOf, userIdOf } from './governance.shared';
import type { ElectionStatus, SeatCategory } from './governance.constants';
import { rankCategory } from './governance.rules';
import type {
  CandidateView,
  ElectionDetail,
  ElectionListItem,
  ElectionTally,
  UserRef,
} from './governance.types';
import { myVoterUnits } from './governance.roll';
import { notices } from '../communication/communication.public';
import { NOTICE } from './governance.constants';

/**
 * Part 22.4 read helpers: response mappers (README 3.4), name / label lookups, the caller's roll rows and the tally builder. No writes.
 */

export type ElectionRollRow = {
  id: number;
  voterKey: string;
  unitId: number;
  unitLabel: string | null;
  personName: string | null;
  state: ElectionVote['state'];
  eligibleAs: 'OWNER' | 'TENANT';
  ineligibleReason: string | null;
  castAt: string | null;
  castChannel: 'SELF' | 'PROXY' | null;
  rollNote: string | null;
  proxyStatus: ElectionVote['proxyStatus'];
  proxyHolder: { id: number; name: string } | null;
  version: number;
};
export type MyElectionRow = {
  id: number;
  voterKey: string;
  state: string;
  /** Reason label code when INELIGIBLE / REMOVED (DUES, NO_LOGIN, OWNERSHIP_ENDED, OFFICER_REMOVED); never an amount. */
  myIneligibleReason: string | null;
  castAt: string | null;
  proxyStatus: string;
};

export const iso = (d: Date | string | null | undefined): string | null =>
  d ? new Date(d).toISOString() : null;
const n = (v: unknown): number => Number(v);

/** `{{x}}At` texts of the election templates (society-local, ≤ 40 characters). */
/** Society-local text for messages and notices (`13 Dec 2026, 1:28 am`). */
export const localText = (d: Date, tz: string): string =>
  new Intl.DateTimeFormat('en-IN', { timeZone: tz, dateStyle: 'medium', timeStyle: 'short' }).format(d);
export const electionLink = (id: number): string => `/me/elections/${id}`;
/** Template data of the election keys (README 3.6). */
export function electionData(ctx: Ctx, e: Election): Record<string, unknown> {
  const tz = tzOf(ctx);
  return {
    electionId: n(e.id),
    title: e.title,
    pollingOpensAt: localText(new Date(e.pollingOpensAt), tz),
    pollingClosesAt: localText(new Date(e.pollingClosesAt), tz),
    nominationsCloseAt: localText(new Date(e.nominationsCloseAt), tz),
    link: electionLink(n(e.id)),
  };
}

// ------------------------------------------------------------------ lookups
export async function userNames(
  ids: (number | null | undefined)[],
  t?: Transaction,
): Promise<Map<number, string>> {
  const want = [...new Set(ids.filter((x): x is number => !!x).map(Number))];
  if (!want.length) return new Map();
  const rows = await User.findAll({ where: { id: want }, attributes: ['id', 'name'], transaction: t });
  return new Map(rows.map(u => [n(u.id), u.name ?? `User ${u.id}`]));
}
export async function unitLabels(
  ids: (number | null | undefined)[],
  t?: Transaction,
): Promise<Map<number, string>> {
  const want = [...new Set(ids.filter((x): x is number => !!x).map(Number))];
  if (!want.length) return new Map();
  const rows = await Unit.findAll({ where: { id: want }, attributes: ['id', 'label'], transaction: t });
  return new Map(rows.map(u => [n(u.id), u.label]));
}
/** First active owner name per unit (roll display of UNIT rows). */
async function ownerNames(
  societyId: number,
  unitIds: number[],
  today: string,
  t?: Transaction,
): Promise<Map<number, string>> {
  if (!unitIds.length) return new Map();
  const rows = await selectRows<{ unitId: number | string; name: string }>(
    `SELECT ur.unitId, r.name FROM unit_residents ur
       JOIN residents r ON r.id = ur.residentId AND r.deletedAt IS NULL
      WHERE ur.societyId = :societyId AND ur.unitId IN (:unitIds) AND ur.relation IN ('OWNER','CO_OWNER','TENANT')
        AND ur.fromDate <= :today AND (ur.toDate IS NULL OR ur.toDate >= :today)
      ORDER BY ur.unitId, FIELD(ur.relation, 'OWNER', 'CO_OWNER', 'TENANT'), ur.id`,
    { societyId, unitIds, today },
    t,
  );
  const out = new Map<number, string>();
  for (const r of rows) if (!out.has(n(r.unitId))) out.set(n(r.unitId), r.name);
  return out;
}

// ------------------------------------------------------------------ election
export function toListItem(e: Election, names: Map<number, string>): ElectionListItem {
  return {
    id: n(e.id),
    title: e.title,
    status: e.status,
    totalSeats: n(e.totalSeats),
    pollingOpensAt: iso(e.pollingOpensAt)!,
    pollingClosesAt: iso(e.pollingClosesAt)!,
    eligibleCount: n(e.eligibleCount),
    ballotsCast: n(e.ballotsCast),
    isUnopposed: !!e.isUnopposed,
    returningOfficer: { id: n(e.returningOfficerUserId), name: names.get(n(e.returningOfficerUserId)) ?? '' },
  };
}
interface TieBreakEntry {
  categoryKey: string;
  witnessName: string;
  candidateIds: number[];
  order: number[];
  elected: number[];
  at: string;
  byUserId: number | null;
}
export const tieBreaksOf = (e: Election): TieBreakEntry[] =>
  (e.tieBreakJson ?? []) as unknown as TieBreakEntry[];

export async function toDetail(ctx: Ctx, e: Election, t?: Transaction): Promise<ElectionDetail> {
  const tb = tieBreaksOf(e);
  const names = await userNames([e.returningOfficerUserId, ...tb.map(x => x.byUserId)], t);
  const by = (id: number | null): UserRef | null => (id ? { id, name: names.get(id) ?? '' } : null);
  return {
    ...toListItem(e, names),
    description: e.description ?? null,
    seatCategories: e.seatCategories,
    voterRules: e.voterRules,
    candidateRules: e.candidateRules,
    voteBasis: e.voteBasis,
    proxyAllowed: !!e.proxyAllowed,
    termStartDate: e.termStartDate ?? null,
    termEndDate: e.termEndDate ?? null,
    announcedAt: iso(e.announcedAt),
    nominationsOpenAt: iso(e.nominationsOpenAt)!,
    nominationsCloseAt: iso(e.nominationsCloseAt)!,
    scrutinyEndsAt: iso(e.scrutinyEndsAt)!,
    withdrawalDeadlineAt: iso(e.withdrawalDeadlineAt)!,
    rollFrozenAt: iso(e.rollFrozenAt),
    rollHash: e.rollHash ?? null,
    blankBallots: n(e.blankBallots),
    countFinalisedAt: iso(e.countFinalisedAt),
    resultsDeclaredAt: iso(e.resultsDeclaredAt),
    committeeTermId: e.committeeTermId ? n(e.committeeTermId) : null,
    cancelReason: e.cancelReason ?? null,
    cancelledAt: iso(e.cancelledAt),
    isReturningOfficer: userIdOf(ctx) === n(e.returningOfficerUserId),
    tieBreaks: tb.map(x => ({
      categoryKey: x.categoryKey,
      witnessName: x.witnessName,
      candidateIds: x.candidateIds,
      order: x.order,
      at: x.at,
      by: by(x.byUserId),
    })),
    integrityStatus: e.integrityStatus,
    version: n(e.version),
  };
}

// ------------------------------------------------------------------ roll rows
export async function toRollRows(
  ctx: Ctx,
  rows: ElectionVote[],
  t?: Transaction,
): Promise<ElectionRollRow[]> {
  const holderIds = rows.map(r => r.proxyHolderVoterId).filter((x): x is number => !!x);
  const holders = holderIds.length
    ? await ElectionVote.findAll({ where: { id: holderIds }, transaction: t })
    : [];
  const all = [...rows, ...holders];
  const labels = await unitLabels(
    all.map(r => r.unitId),
    t,
  );
  const people = await userNames(
    all.map(r => (r.voterKey.startsWith('P') ? r.userId : null)),
    t,
  );
  const owners = await ownerNames(
    societyIdOf(ctx),
    [...new Set(all.filter(r => r.voterKey.startsWith('U')).map(r => n(r.unitId)))],
    todayOf(ctx),
    t,
  );
  const nameOf = (r: ElectionVote) =>
    r.voterKey.startsWith('P') ? (people.get(n(r.userId)) ?? null) : (owners.get(n(r.unitId)) ?? null);
  const byId = new Map(holders.map(h => [n(h.id), h]));
  return rows.map(r => {
    const h = r.proxyHolderVoterId ? byId.get(n(r.proxyHolderVoterId)) : undefined;
    return {
      id: n(r.id),
      voterKey: r.voterKey,
      unitId: n(r.unitId),
      unitLabel: labels.get(n(r.unitId)) ?? null,
      personName: nameOf(r),
      state: r.state,
      eligibleAs: r.eligibleAs,
      ineligibleReason: r.ineligibleReason ?? null,
      castAt: iso(r.castAt),
      castChannel: r.castChannel ?? null,
      rollNote: r.rollNote ?? null,
      proxyStatus: r.proxyStatus,
      proxyHolder: h
        ? {
            id: n(h.id),
            name:
              (h.voterKey.startsWith('P') ? people.get(n(h.userId)) : labels.get(n(h.unitId))) ?? h.voterKey,
          }
        : null,
      version: n(r.version),
    };
  });
}
export const toMyRow = (r: ElectionVote): MyElectionRow => ({
  id: n(r.id),
  voterKey: r.voterKey,
  state: r.state,
  myIneligibleReason: r.state === 'INELIGIBLE' || r.state === 'REMOVED' ? (r.ineligibleReason ?? null) : null,
  castAt: iso(r.castAt),
  proxyStatus: r.proxyStatus,
});

/**
 * BR-22-45: the roll rows of `election` the caller may cast for now (MEMBER basis: `P<userId>`; UNIT basis: units with an active OWNER /
 * CO_OWNER link with a login, or TENANT when the row is TENANT). Any state; ELIGIBLE rows first.
 */
export async function callerRows(
  ctx: Ctx,
  electionId: number,
  t?: Transaction,
  lock = false,
): Promise<ElectionVote[]> {
  const userId = userIdOf(ctx);
  if (!userId) return [];
  const societyId = societyIdOf(ctx);
  const units = await myVoterUnits(societyId, userId, todayOf(ctx), t);
  const ownerUnits = units.filter(u => u.relation !== 'TENANT').map(u => u.unitId);
  const tenantUnits = units.filter(u => u.relation === 'TENANT').map(u => u.unitId);
  const or: object[] = [{ voterKey: `P${userId}` }];
  if (ownerUnits.length) or.push({ voterKey: { [Op.like]: 'U%' }, unitId: ownerUnits });
  if (tenantUnits.length)
    or.push({ voterKey: { [Op.like]: 'U%' }, unitId: tenantUnits, eligibleAs: 'TENANT' });
  const rows = await ElectionVote.findAll({
    where: { societyId, electionId, [Op.or]: or } as WhereOptions,
    order: [['id', 'ASC']],
    transaction: t,
    ...(lock && t ? { lock: t.LOCK.UPDATE } : {}),
  });
  const rank = (s: string) => (s === 'ELIGIBLE' ? 0 : s === 'VOTED' ? 1 : 2);
  return rows.sort((a, b) => rank(a.state) - rank(b.state) || n(a.id) - n(b.id));
}

/** The roll row a sponsor or proxy holder `userId` stands on (ELIGIBLE first), or null. */
export async function rowOfUser(
  societyId: number,
  election: Election,
  userId: number,
  today: string,
  t?: Transaction,
): Promise<ElectionVote | null> {
  if (election.voteBasis === 'MEMBER')
    return ElectionVote.findOne({
      where: { societyId, electionId: election.id, voterKey: `P${userId}` },
      transaction: t,
    });
  const units = await myVoterUnits(societyId, userId, today, t);
  const owner = units.filter(u => u.relation !== 'TENANT').map(u => u.unitId);
  const tenant = units.filter(u => u.relation === 'TENANT').map(u => u.unitId);
  const or: object[] = [];
  if (owner.length) or.push({ unitId: owner });
  if (tenant.length) or.push({ unitId: tenant, eligibleAs: 'TENANT' });
  if (!or.length) return null;
  const rows = await ElectionVote.findAll({
    where: { societyId, electionId: election.id, voterKey: { [Op.like]: 'U%' }, [Op.or]: or } as WhereOptions,
    order: [['id', 'ASC']],
    transaction: t,
  });
  return rows.find(r => r.state === 'ELIGIBLE') ?? rows[0] ?? null;
}

// ------------------------------------------------------------------ candidates
export interface Sponsors {
  proposerUserId: number;
  seconderUserId: number;
}
export const sponsorsOf = (c: ElectionCandidate): Sponsors | null =>
  ((c.eligibilityCheck as { sponsors?: Sponsors } | null)?.sponsors ?? null) as Sponsors | null;

/**
 * README 3.4 `CandidateView`. `full`: officer and `elections.view` holders (sponsors, filing, reasons, checks). Counters: after the count for
 * the officer, after the declaration for everyone (BR-22-65).
 */
export async function toCandidates(
  ctx: Ctx,
  e: Election,
  list: ElectionCandidate[],
  o: { full: boolean },
  t?: Transaction,
): Promise<CandidateView[]> {
  const labels = await unitLabels(
    list.map(c => c.unitId),
    t,
  );
  const sponsorIds = list.flatMap(c => {
    const s = sponsorsOf(c);
    return s ? [s.proposerUserId, s.seconderUserId] : [];
  });
  const names = o.full ? await userNames(sponsorIds, t) : new Map<number, string>();
  const officerCounted = userIdOf(ctx) === n(e.returningOfficerUserId) && !!e.countFinalisedAt;
  const showCounts = e.status === 'RESULTS_DECLARED' || officerCounted;
  return list.map(c => {
    const s = sponsorsOf(c);
    const v: CandidateView = {
      id: n(c.id),
      userId: n(c.userId),
      candidateName: c.candidateName,
      unit: { id: n(c.unitId), label: labels.get(n(c.unitId)) ?? '' },
      seatCategoryKey: c.seatCategoryKey,
      status: c.status,
      manifesto: c.manifesto ?? null,
      photoFileId: c.photoFileId ? n(c.photoFileId) : null,
      version: n(c.version),
    };
    if (o.full) {
      v.proposer = {
        voteId: n(c.proposerVoteId),
        name: s ? (names.get(s.proposerUserId) ?? null) : null,
        consent: c.proposerConsent,
      };
      v.seconder = {
        voteId: n(c.seconderVoteId),
        name: s ? (names.get(s.seconderUserId) ?? null) : null,
        consent: c.seconderConsent,
      };
      v.filedBy = c.filedBy;
      v.rejectReason = c.rejectReason ?? null;
      v.eligibilityCheck = c.eligibilityCheck ?? null;
    }
    if (showCounts) {
      v.voteCount = n(c.voteCount);
      v.finalRank = c.finalRank === null || c.finalRank === undefined ? null : n(c.finalRank);
      v.tieFlag = !!c.tieFlag;
    }
    return v;
  });
}

// ------------------------------------------------------------------ tally (BR-22-63, BR-22-65, BR-22-66)
export const BALLOT_STATUSES = ['ACCEPTED', 'ELECTED', 'NOT_ELECTED'] as const;
export interface CategoryCount {
  cat: SeatCategory;
  candidates: ElectionCandidate[];
  contested: boolean;
  ranked: ReturnType<typeof rankCategory>;
  draw: TieBreakEntry | undefined;
  /** Winner ids in order: clear winners by rank, then the draw winners. */
  winners: number[];
  tiePending: boolean;
}
/** Per category: the ballot candidates, ranking, the stored draw and the winners (pure on rows already read). */
export function countCategories(e: Election, cands: ElectionCandidate[]): CategoryCount[] {
  const draws = tieBreaksOf(e);
  return e.seatCategories.map(cat => {
    const list = cands
      .filter(c => c.seatCategoryKey === cat.key && (BALLOT_STATUSES as readonly string[]).includes(c.status))
      .sort((a, b) => a.candidateName.localeCompare(b.candidateName));
    const ranked = rankCategory(
      list.map(c => ({ id: n(c.id), name: c.candidateName, voteCount: n(c.voteCount) })),
      cat.seats,
    );
    const draw = draws.find(d => d.categoryKey === cat.key);
    const winners = [...ranked.elected, ...(ranked.tied.length && draw ? draw.elected : [])];
    return {
      cat,
      candidates: list,
      contested: list.length > cat.seats,
      ranked,
      draw,
      winners,
      tiePending: ranked.tied.length > 0 && !draw,
    };
  });
}
export const contestedOf = (e: Election, cands: ElectionCandidate[]) =>
  countCategories(
    e,
    cands.filter(c => c.status === 'ACCEPTED'),
  ).filter(c => c.contested);

/** README 3.4 `ElectionTally` (call only when counters may be shown). */
export async function tallyOf(e: Election, t?: Transaction): Promise<ElectionTally> {
  const cands = await ElectionCandidate.findAll({ where: { electionId: e.id }, transaction: t });
  const cats = countCategories(e, cands);
  const declared = e.status === 'RESULTS_DECLARED';
  const elected: ElectionTally['elected'] = [];
  if (declared)
    for (const c of cats)
      for (const id of c.winners) {
        const x = c.candidates.find(k => n(k.id) === id)!;
        elected.push({
          candidateId: id,
          userId: n(x.userId),
          name: x.candidateName,
          seatCategoryKey: c.cat.key,
          rank: x.finalRank ? n(x.finalRank) : 0,
        });
      }
  return {
    status: e.status,
    categories: cats.map(c => ({
      key: c.cat.key,
      label: c.cat.label,
      seats: c.cat.seats,
      contested: c.contested,
      candidates: c.ranked.ranked.map(r => {
        const x = c.candidates.find(k => n(k.id) === r.id)!;
        return {
          id: r.id,
          name: r.name,
          voteCount: r.voteCount,
          rank: x.finalRank ? n(x.finalRank) : r.rank,
          tieFlag: !!x.tieFlag,
        };
      }),
      tiePending: c.tiePending,
    })),
    ballotsCast: n(e.ballotsCast),
    blankBallots: n(e.blankBallots),
    eligibleCount: n(e.eligibleCount),
    elected,
    committeeTermId: e.committeeTermId ? n(e.committeeTermId) : null,
    resultsDeclaredAt: iso(e.resultsDeclaredAt),
    resultHash: e.resultHash ?? null,
  };
}

// ------------------------------------------------------------------ misc
export const ACTIVE_STAGES: readonly ElectionStatus[] = [
  'ANNOUNCED',
  'NOMINATIONS_OPEN',
  'SCRUTINY',
  'WITHDRAWAL',
  'POLLING',
  'COUNTING',
];
export async function proxySettings(societyId: number) {
  const s = await governanceSettings(societyId);
  return { deadlineHours: s.proxyDeadlineHours, maxPerHolder: s.proxyMaxPerHolder };
}

// ------------------------------------------------------------------ module 16 notice
/** Module 16 system notice (announce and results), after commit; a failure never undoes the action. */
export async function systemNotice(ctx: Ctx, e: Election, what: 'announce' | 'results'): Promise<void> {
  try {
    const tz = tzOf(ctx);
    const d = (x: Date) => localText(new Date(x), tz);
    const body =
      what === 'announce'
        ? `The managing committee election "${e.title}" is announced. Nominations: ${d(e.nominationsOpenAt)} to ${d(e.nominationsCloseAt)}. Voting: ${d(e.pollingOpensAt)} to ${d(e.pollingClosesAt)}.`
        : `The result of the managing committee election "${e.title}" is declared. Open the app to see the elected members.`;
    const { noticeId } = await notices.createSystemNotice(ctx, {
      sourceModule: NOTICE.sourceModule,
      sourceRefType: what === 'announce' ? NOTICE.electionRef : `${NOTICE.electionRef}_result`,
      sourceRefId: n(e.id),
      title: what === 'announce' ? `Election announced: ${e.title}` : `Election result: ${e.title}`,
      body,
      category: NOTICE.category as never,
      audience: { type: 'ALL', relation: 'OWNERS' },
      actions: [{ type: 'LINK', url: electionLink(n(e.id)), label: 'Open the election' }],
    });
    if (what === 'announce')
      await Election.update({ noticeId }, { where: { id: e.id, noticeId: null } as never });
  } catch {
    // the notice is a courtesy copy; the template notification already went out
  }
}
