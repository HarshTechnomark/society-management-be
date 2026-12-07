import { createHash, createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { env } from '../../lib/env';
import { AppError } from '../../utils/errors';
import {
  LIMITS,
  type MeetingType,
  type PassRule,
  type PollOutcome,
  type QuorumRule,
  type ResolutionKind,
  type SpecialMajority,
} from './governance.constants';
import { addDaysYmd, daysBetween } from './governance.time';

/**
 * Pure rules of module 22 (no database). Unit tested in `tests/modules/governance/governance.rules.test.ts`; parts call these and never
 * re-implement them. Every function follows the business rule named in its comment, with the worked examples of the spec.
 */

// ------------------------------------------------------------------ notice period (BR-22-2, BR-22-3, BR-22-7)
/** Clear days between two local dates: both ends excluded (2026-10-30 → 2026-11-14 = 14). */
export const clearDaysBetween = (fromYmd: string, toYmd: string): number => daysBetween(fromYmd, toYmd) - 1;
/** BR-22-2: earliest valid meeting date = local publish date + N + 1 (published 2026-10-30, N = 14 → 2026-11-14). */
export const earliestMeetingDate = (publishYmd: string, noticeDays: number): string =>
  addDaysYmd(publishYmd, noticeDays + 1);

export interface NoticeDaysSettings {
  noticeDaysAgm: number;
  noticeDaysSgm: number;
  noticeDaysCommittee: number;
  noticeDaysSubCommittee: number;
  noticeDaysAdjourned: number;
}
/** BR-22-2: required clear days of a meeting type; a continuation of an adjourned AGM or SGM uses `noticeDaysAdjourned`. */
export function noticeDaysFor(type: MeetingType, isContinuation: boolean, s: NoticeDaysSettings): number {
  if (isContinuation && (type === 'AGM' || type === 'SGM')) return s.noticeDaysAdjourned;
  return {
    AGM: s.noticeDaysAgm,
    SGM: s.noticeDaysSgm,
    COMMITTEE: s.noticeDaysCommittee,
    SUB_COMMITTEE: s.noticeDaysSubCommittee,
  }[type];
}

export type NoticeCheck =
  | { ok: true; shortNotice: boolean }
  | { ok: false; code: 'NOTICE_PERIOD_TOO_SHORT' | 'SHORT_NOTICE_NOT_ALLOWED'; earliestDate: string };
/**
 * BR-22-2 / BR-22-3 (also BR-22-8 on reschedule): enough clear days → ok. Too few: a committee or sub-committee meeting with
 * `shortNoticeCommittee` on and a reason passes as short notice; an AGM / SGM with a reason, or a committee meeting with the setting off and a
 * reason, is `SHORT_NOTICE_NOT_ALLOWED`; without a reason it is `NOTICE_PERIOD_TOO_SHORT` (with the earliest date).
 */
export function checkNoticePeriod(i: {
  type: MeetingType;
  publishYmd: string;
  meetingYmd: string;
  requiredDays: number;
  shortNoticeCommittee: boolean;
  shortNoticeReason?: string | null;
}): NoticeCheck {
  const earliestDate = earliestMeetingDate(i.publishYmd, i.requiredDays);
  if (i.meetingYmd >= earliestDate) return { ok: true, shortNotice: false };
  const committee = i.type === 'COMMITTEE' || i.type === 'SUB_COMMITTEE';
  if (i.shortNoticeReason) {
    if (committee && i.shortNoticeCommittee) return { ok: true, shortNotice: true };
    return { ok: false, code: 'SHORT_NOTICE_NOT_ALLOWED', earliestDate };
  }
  return { ok: false, code: 'NOTICE_PERIOD_TOO_SHORT', earliestDate };
}
/** BR-22-7: an AGM / SGM agenda item may be added or changed only while clear days from today to the meeting ≥ required days. */
export const agendaAmendmentAllowed = (
  type: MeetingType,
  todayYmd: string,
  meetingYmd: string,
  requiredDays: number,
): boolean => !(type === 'AGM' || type === 'SGM') || clearDaysBetween(todayYmd, meetingYmd) >= requiredDays;

// ------------------------------------------------------------------ quorum (BR-22-17)
/**
 * BR-22-17: MAJORITY floor(base/2)+1; FRACTION ceil(base × bp / 10000); FIXED; LOWER_OF min(FRACTION, fixed); HIGHER_OF max(…). Capped at base
 * and at least 1; 0 for a continuation when `adjournedQuorum = NONE`. 72 flats, LOWER_OF 3333 / 20 → 20.
 */
export function quorumRequired(base: number, r: QuorumRule, o: { adjournedNone?: boolean } = {}): number {
  if (o.adjournedNone) return 0;
  const fraction = Math.ceil((base * (r.fractionBp ?? 10000)) / 10000);
  const fixed = r.fixed ?? base;
  const raw = {
    MAJORITY: Math.floor(base / 2) + 1,
    FRACTION: fraction,
    FIXED: fixed,
    LOWER_OF: Math.min(fraction, fixed),
    HIGHER_OF: Math.max(fraction, fixed),
  }[r.rule];
  return Math.max(1, Math.min(raw, base));
}

// ------------------------------------------------------------------ resolutions (BR-22-22, BR-22-27, BR-22-28)
/**
 * BR-22-27 (+ BR-22-28 casting vote, which adds one to its side for the decision only). Abstentions never count. ORDINARY: for > against.
 * SPECIAL TWO_THIRDS: cast ≥ 1 and for × 3 ≥ 2 × cast; THREE_QUARTERS: for × 4 ≥ 3 × cast. Zero cast → FAILED.
 */
export function resolutionOutcome(i: {
  kind: ResolutionKind;
  votesFor: number;
  votesAgainst: number;
  specialMajority: SpecialMajority;
  castingVote?: 'FOR' | 'AGAINST' | null;
}): 'PASSED' | 'FAILED' {
  const f = i.votesFor + (i.castingVote === 'FOR' ? 1 : 0);
  const a = i.votesAgainst + (i.castingVote === 'AGAINST' ? 1 : 0);
  const cast = f + a;
  if (cast < 1) return 'FAILED';
  if (i.kind === 'ORDINARY') return f > a ? 'PASSED' : 'FAILED';
  if (i.specialMajority === 'THREE_QUARTERS') return f * 4 >= 3 * cast ? 'PASSED' : 'FAILED';
  return f * 3 >= 2 * cast ? 'PASSED' : 'FAILED';
}
/** BR-22-28: a casting vote is allowed only on a tie of an ORDINARY resolution in a committee or sub-committee meeting with the setting on. */
export const castingVoteAllowed = (i: {
  chairCastingVote: boolean;
  meetingType: MeetingType;
  kind: ResolutionKind;
  votesFor: number;
  votesAgainst: number;
}): boolean =>
  i.chairCastingVote &&
  (i.meetingType === 'COMMITTEE' || i.meetingType === 'SUB_COMMITTEE') &&
  i.kind === 'ORDINARY' &&
  i.votesFor === i.votesAgainst;
/** BR-22-22: for + against + abstain ≤ votingPresent. */
export const votesWithinPresent = (v: { for: number; against: number; abstain: number }, present: number) =>
  v.for + v.against + v.abstain <= present;

// ------------------------------------------------------------------ polls (BR-22-41 to BR-22-49)
export interface PollOptionInput {
  label: string;
  isAbstain?: boolean;
  isPassOption?: boolean;
}
/** Lower-cased, trimmed label: `poll_options.labelKey` (unique per poll). */
export const labelKeyOf = (label: string): string => label.trim().toLocaleLowerCase('en-IN');
/** BR-22-41: the option and choice rules; returns the problems (empty = valid → otherwise `422 POLL_OPTIONS_INVALID`). */
export function pollOptionProblems(i: {
  choiceType: 'SINGLE' | 'MULTIPLE';
  minChoices: number;
  maxChoices: number;
  passRule: PassRule;
  options: PollOptionInput[];
}): string[] {
  const out: string[] = [];
  const n = i.options.length;
  if (n < LIMITS.pollOptionsMin || n > LIMITS.pollOptionsMax) out.push('A poll has 2 to 20 options');
  if (new Set(i.options.map(o => labelKeyOf(o.label))).size !== n) out.push('Option labels must be unique');
  if (i.options.some(o => !o.label.trim() || o.label.trim().length > LIMITS.optionLabelMax))
    out.push('An option label has 1 to 200 characters');
  if (i.choiceType === 'SINGLE' && (i.minChoices !== 1 || i.maxChoices !== 1))
    out.push('A single choice poll takes exactly one choice');
  if (
    i.choiceType === 'MULTIPLE' &&
    !(i.minChoices >= 1 && i.minChoices <= i.maxChoices && i.maxChoices <= n && i.maxChoices >= 2)
  )
    out.push('Choices must satisfy 1 ≤ min ≤ max ≤ options and max ≥ 2');
  if (i.options.filter(o => o.isAbstain).length > 1) out.push('At most one abstain option');
  if (i.options.some(o => o.isAbstain && o.isPassOption))
    out.push('The abstain option cannot be the pass option');
  if (i.passRule !== 'NONE') {
    if (i.choiceType !== 'SINGLE') out.push('A pass rule needs a single choice poll');
    if (i.options.filter(o => o.isPassOption).length !== 1)
      out.push('A pass rule needs exactly one pass option');
  } else if (i.options.some(o => o.isPassOption)) out.push('A pass option needs a pass rule');
  return out;
}
/** BR-22-43 / BR-22-44 / BR-22-50 combinations; returns the problems (→ `422 POLL_SETTINGS_INVALID`). */
export function pollSettingProblems(i: {
  pollKind: 'INFORMAL' | 'FORMAL';
  isAnonymous: boolean;
  allowVoteChange: boolean;
  resultVisibility: 'LIVE' | 'AFTER_CLOSE' | 'ADMIN_ONLY';
  audience: 'OWNERS' | 'RESIDENTS' | 'COMMITTEE';
  voteBasis: 'UNIT' | 'MEMBER';
  buildingIds?: number[] | null;
  tenantsMayVote: boolean;
}): string[] {
  const out: string[] = [];
  if (i.allowVoteChange && (i.isAnonymous || i.pollKind === 'FORMAL'))
    out.push('Only a named informal poll allows a vote change');
  if (i.pollKind === 'FORMAL' && i.resultVisibility === 'LIVE')
    out.push('A formal poll cannot show live results');
  if (i.audience === 'RESIDENTS' && !i.tenantsMayVote)
    out.push('Residents audience needs governance.tenantsMayVote');
  if (i.audience === 'COMMITTEE' && i.voteBasis !== 'MEMBER') out.push('A committee poll votes per member');
  if (i.audience === 'COMMITTEE' && i.buildingIds?.length) out.push('A committee poll has no buildings');
  return out;
}
/** BR-22-42: opensAt ≥ now (server time), closesAt 1 hour to 60 days after opensAt. */
export function pollWindowValid(opensAt: Date, closesAt: Date, now: Date): boolean {
  const span = closesAt.getTime() - opensAt.getTime();
  return (
    opensAt.getTime() >= now.getTime() - 60_000 && // one minute of grace for "now"
    span >= LIMITS.pollMinWindowMs &&
    span <= LIMITS.pollMaxWindowDays * 86_400_000
  );
}
/** BR-22-48: below the participation quorum → CLOSED_INVALID. */
export const participationMet = (ballotsCast: number, eligibleCount: number, minBp: number | null): boolean =>
  minBp == null || ballotsCast * 10000 >= minBp * eligibleCount;
/** BR-22-49: SIMPLE_MAJORITY pass × 2 > cast; TWO_THIRDS pass × 3 ≥ 2 × cast; THREE_QUARTERS pass × 4 ≥ 3 × cast; cast = 0 fails. */
export function pollOutcome(passRule: PassRule, passCount: number, cast: number): PollOutcome {
  if (passRule === 'NONE') return 'NO_RULE';
  if (cast <= 0) return 'FAILED';
  const ok =
    passRule === 'SIMPLE_MAJORITY'
      ? passCount * 2 > cast
      : passRule === 'TWO_THIRDS'
        ? passCount * 3 >= 2 * cast
        : passCount * 4 >= 3 * cast;
  return ok ? 'PASSED' : 'FAILED';
}
/** BR-22-47: may this viewer see the tallies now? */
export function resultsVisible(i: {
  status: string;
  resultVisibility: 'LIVE' | 'AFTER_CLOSE' | 'ADMIN_ONLY';
  resultsPublished: boolean;
  isAnonymous: boolean;
  ballotsCast: number;
  anonymousMinBallots: number;
  viewer: 'ADMIN' | 'VOTER';
}): boolean {
  const closed = i.status === 'CLOSED' || i.status === 'CLOSED_INVALID';
  if (i.status === 'CLOSED_INVALID') return i.viewer === 'ADMIN';
  if (closed) {
    if (i.resultVisibility === 'ADMIN_ONLY' && !i.resultsPublished) return i.viewer === 'ADMIN';
    return true;
  }
  if (i.status !== 'OPEN' || i.resultVisibility !== 'LIVE') return false;
  return !i.isAnonymous || i.ballotsCast >= i.anonymousMinBallots;
}

// ------------------------------------------------------------------ elections (BR-22-56, BR-22-57, BR-22-63 to BR-22-66)
export interface ElectionTimeline {
  nominationsOpenAt: Date;
  nominationsCloseAt: Date;
  scrutinyEndsAt: Date;
  withdrawalDeadlineAt: Date;
  pollingOpensAt: Date;
  pollingClosesAt: Date;
}
export const TIMELINE_KEYS: readonly (keyof ElectionTimeline)[] = [
  'nominationsOpenAt',
  'nominationsCloseAt',
  'scrutinyEndsAt',
  'withdrawalDeadlineAt',
  'pollingOpensAt',
  'pollingClosesAt',
];
/**
 * BR-22-56: strictly increasing; each gap ≥ `minStageHours` except the polling window (≥ 6 h); `nominationsOpenAt` ≥ `announceAt` +
 * minStageHours when `announceAt` is given. Returns the offending field names (→ `422 ELECTION_TIMELINE_INVALID`).
 */
export function timelineProblems(t: ElectionTimeline, minStageHours: number, announceAt?: Date): string[] {
  const out: string[] = [];
  const h = 3_600_000;
  for (let i = 1; i < TIMELINE_KEYS.length; i++) {
    const prev = t[TIMELINE_KEYS[i - 1]!].getTime();
    const cur = t[TIMELINE_KEYS[i]!].getTime();
    const min = TIMELINE_KEYS[i] === 'pollingClosesAt' ? LIMITS.pollingWindowMinHours : minStageHours;
    if (cur - prev < min * h) out.push(TIMELINE_KEYS[i]!);
  }
  if (announceAt && t.nominationsOpenAt.getTime() - announceAt.getTime() < minStageHours * h)
    out.push('nominationsOpenAt');
  return [...new Set(out)];
}
/** BR-22-56 / BR-22-57: total in [minStrength, maxStrength] ∩ [3, 25], = Σ seats; 1–6 categories, unique keys, first GENERAL. */
export function seatProblems(
  totalSeats: number,
  categories: { key: string; seats: number }[],
  o: { minStrength: number; maxStrength: number },
): string[] {
  const out: string[] = [];
  const lo = Math.max(LIMITS.seatsMin, o.minStrength);
  const hi = Math.min(LIMITS.seatsMax, o.maxStrength);
  if (totalSeats < lo || totalSeats > hi) out.push(`totalSeats must be between ${lo} and ${hi}`);
  if (!categories.length || categories.length > LIMITS.seatCategoriesMax) out.push('1 to 6 seat categories');
  if (categories[0]?.key !== 'GENERAL') out.push('The first category is GENERAL');
  if (new Set(categories.map(c => c.key)).size !== categories.length)
    out.push('Category keys must be unique');
  if (categories.some(c => !/^[A-Z][A-Z0-9_]{1,19}$/.test(c.key) || c.seats < 1))
    out.push('Invalid category');
  if (categories.reduce((s, c) => s + c.seats, 0) !== totalSeats)
    out.push('Category seats must add up to totalSeats');
  return out;
}
export interface RankedCandidate {
  id: number;
  name: string;
  voteCount: number;
}
/**
 * BR-22-63 / BR-22-65 / BR-22-66 for ONE category: rank by votes (ties by name for display only). `elected` are the candidates clearly inside
 * the seats; `tied` are the candidates with the vote count that straddles the last seat (empty when none), of whom `drawSeats` must be chosen
 * by lot. Unopposed (candidates ≤ seats): all elected, no tie.
 */
export function rankCategory(
  candidates: RankedCandidate[],
  seats: number,
): { ranked: (RankedCandidate & { rank: number })[]; elected: number[]; tied: number[]; drawSeats: number } {
  const sorted = [...candidates].sort((a, b) => b.voteCount - a.voteCount || a.name.localeCompare(b.name));
  const ranked = sorted.map(c => ({ ...c, rank: 1 + sorted.filter(o => o.voteCount > c.voteCount).length }));
  if (sorted.length <= seats) return { ranked, elected: sorted.map(c => c.id), tied: [], drawSeats: 0 };
  const cutoff = sorted[seats - 1]!.voteCount;
  const above = sorted.filter(c => c.voteCount > cutoff);
  const atCutoff = sorted.filter(c => c.voteCount === cutoff);
  const drawSeats = seats - above.length;
  if (atCutoff.length <= drawSeats)
    return { ranked, elected: [...above, ...atCutoff].map(c => c.id), tied: [], drawSeats: 0 };
  return { ranked, elected: above.map(c => c.id), tied: atCutoff.map(c => c.id), drawSeats };
}
/** BR-22-66: Fisher–Yates shuffle with `crypto.randomInt`; the first `k` are elected. `rand` is injectable for tests. */
export function drawOfLots(
  tiedIds: number[],
  k: number,
  rand: (max: number) => number = randomInt,
): { order: number[]; elected: number[] } {
  const order = [...tiedIds];
  for (let i = order.length - 1; i > 0; i--) {
    const j = rand(i + 1);
    [order[i], order[j]] = [order[j]!, order[i]!];
  }
  return { order, elected: order.slice(0, k) };
}
/** BR-22-64: per contested category 0..seats accepted candidates, no duplicates, no unknown category; returns the problems. */
export function ballotProblems(
  choices: { seatCategoryKey: string; candidateIds: number[] }[],
  contested: Map<string, { seats: number; candidateIds: Set<number> }>,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const c of choices) {
    const cat = contested.get(c.seatCategoryKey);
    if (!cat) out.push(`Unknown or uncontested category ${c.seatCategoryKey}`);
    else {
      if (seen.has(c.seatCategoryKey)) out.push(`Category ${c.seatCategoryKey} given twice`);
      if (new Set(c.candidateIds).size !== c.candidateIds.length) out.push('Duplicate candidates');
      if (c.candidateIds.length > cat.seats) out.push(`Too many choices in ${c.seatCategoryKey}`);
      if (c.candidateIds.some(id => !cat.candidateIds.has(id))) out.push('Unknown candidate');
    }
    seen.add(c.seatCategoryKey);
  }
  return out;
}

// ------------------------------------------------------------------ secrecy, seal and hashes (BR-22-35, BR-22-46, BR-22-75, BR-22-83)
/** Canonical JSON: object keys sorted at every level, arrays kept in order. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null);
  if (v instanceof Date) return JSON.stringify(v.toISOString());
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter(k => o[k] !== undefined)
    .sort()
    .map(k => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
    .join(',')}}`;
}
export const sha256Hex = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');
/** BR-22-46: SHA-256 of the sorted `voterKey` list (canonical JSON array). */
export const rollHashOf = (voterKeys: string[]): string => sha256Hex(canonicalJson([...voterKeys].sort()));
/** BR-22-83: SHA-256 of canonical(finalTally) + rollHash. */
export const resultHashOf = (finalTally: unknown, rollHash: string | null): string =>
  sha256Hex(canonicalJson(finalTally) + (rollHash ?? ''));
/** BR-22-35: SHA-256 of canonical `{ meetingNo, minutesText, resolutions[], present }`. */
export const minutesHashOf = (i: {
  meetingNo: string | null;
  minutesText: string;
  resolutions: {
    resolutionNo: string;
    votesFor: number;
    votesAgainst: number;
    votesAbstain: number;
    status: string;
  }[];
  present: number;
}): string => sha256Hex(canonicalJson(i));
/**
 * BR-22-75 (coordinator decision: the business rule wins over the 15-minute vs minute contradiction of 7.7 / 8.6): the roll row of a SECRET
 * ballot (anonymous poll, formal poll, election) keeps `castAt` rounded DOWN to a 15-minute bucket; a named informal poll keeps the minute.
 */
export const CAST_BUCKET_MINUTES = 15;
export function roundCastAt(at: Date, secret: boolean): Date {
  const step = (secret ? CAST_BUCKET_MINUTES : 1) * 60_000;
  return new Date(Math.floor(at.getTime() / step) * step);
}

// ------------------------------------------------------------------ venue QR (BR-22-14)
const DEV_QR_KEY = createHash('sha256').update('societyapp-dev-governance-qr-key').digest();
/** HMAC key from env `GOVERNANCE_QR_KEY` (required in production; development and tests use a fixed key). */
export function qrKey(): Buffer {
  const raw = env().GOVERNANCE_QR_KEY;
  if (raw) return Buffer.from(raw, 'base64');
  if (env().NODE_ENV === 'production')
    throw new AppError(500, 'GOVERNANCE_QR_KEY_UNAVAILABLE', 'The venue QR key is not available');
  return DEV_QR_KEY;
}
export const qrWindowOf = (at: Date, tokenSeconds: number): number =>
  Math.floor(at.getTime() / 1000 / tokenSeconds);
/** base64url(HMAC-SHA256(key, meetingId + ':' + window)). Never stored, never logged. */
export const qrTokenFor = (meetingId: number, window: number, key: Buffer = qrKey()): string =>
  createHmac('sha256', key).update(`${meetingId}:${window}`, 'utf8').digest('base64url');
/** Valid in its own window and the next one. */
export function qrTokenValid(token: string, meetingId: number, at: Date, tokenSeconds: number): boolean {
  const w = qrWindowOf(at, tokenSeconds);
  const given = Buffer.from(token, 'utf8');
  return [w, w - 1].some(win => {
    const want = Buffer.from(qrTokenFor(meetingId, win), 'utf8');
    return want.length === given.length && timingSafeEqual(want, given);
  });
}
/** `validUntil` of the token issued now: the end of the next window. */
export const qrValidUntil = (at: Date, tokenSeconds: number): Date =>
  new Date((qrWindowOf(at, tokenSeconds) + 2) * tokenSeconds * 1000);

// ------------------------------------------------------------------ text (BR-22-33, BR-22-87)
/** Control characters other than tab / newline are rejected by validation; this strips HTML tags from minutes text (BR-22-33). */
export const stripHtml = (s: string): string => s.replace(/<\/?[a-zA-Z][^>]*>/g, '');

// ------------------------------------------------------------------ election timeline (7.7)
type ElectionStage = {
  status: string;
  nominationsOpenAt: Date | string;
  nominationsCloseAt: Date | string;
  scrutinyEndsAt: Date | string;
  withdrawalDeadlineAt: Date | string;
  pollingOpensAt: Date | string;
  pollingClosesAt: Date | string;
};
/**
 * The next boundary of the current election stage (ISO string), shared by `GET /me/elections` (22.4) and the governance home (22.5); null
 * once polling closed. In WITHDRAWAL the boundary is the withdrawal deadline until it passes, then the polling opening.
 */
export function nextDeadlineOf(e: ElectionStage, at: Date): string | null {
  const iso = (d: Date | string) => new Date(d).toISOString();
  switch (e.status) {
    case 'ANNOUNCED':
      return iso(e.nominationsOpenAt);
    case 'NOMINATIONS_OPEN':
      return iso(e.nominationsCloseAt);
    case 'SCRUTINY':
      return iso(e.scrutinyEndsAt);
    case 'WITHDRAWAL':
      return new Date(e.withdrawalDeadlineAt).getTime() > at.getTime()
        ? iso(e.withdrawalDeadlineAt)
        : iso(e.pollingOpensAt);
    case 'POLLING':
      return iso(e.pollingClosesAt);
    default:
      return null;
  }
}
