import { QueryTypes, Transaction, type Model, type ModelStatic, type WhereOptions } from 'sequelize';
import { sequelize } from '../../models';
import { now, nowMs } from '../../lib/clock';
import { logger } from '../../lib/logger';
import { emitToRoom } from '../../lib/realtime';
import { audit } from '../../utils/audit';
import {
  AppError,
  ConflictError,
  NotFoundError,
  UnprocessableError,
  type FieldError,
} from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { getSocietyInfo } from '../access-control/access-control.access';
import { stepUpMinutesFor } from '../auth/auth.sessions';
import { notify, type NotifyOptions, type Recipient } from '../communication/communication.public';
import { settings } from '../society-setup/society-setup.public';
import { COMMITTEE_SETTING, ERR, SETTING, type MeetingType, type QuorumRule } from './governance.constants';
import { DEFAULT_TZ, todayIn } from './governance.time';
import type { GovernanceSettings } from './governance.types';

/** Helpers shared by the foundation and the parts: context, errors, transactions, locks, settings, audit, after-commit side effects. */

// ------------------------------------------------------------------ context
export function societyIdOf(ctx: Ctx): number {
  const id = ctx.society?.id;
  if (!id) throw new Error('governance: the context carries no society');
  return id;
}
export const tzOf = (ctx: Ctx): string => ctx.society?.timezone || DEFAULT_TZ;
/** Society-local today of the caller's society. */
export const todayOf = (ctx: Ctx): string => todayIn(now(), tzOf(ctx));
export const userIdOf = (ctx: Ctx): number | null => ctx.user?.id ?? null;
/** A context for jobs and hooks acting on one society (system actor; audit `actorRole 'system'`). */
export async function societyCtx(societyId: number, requestId = 'governance-job'): Promise<Ctx> {
  const s = await getSocietyInfo(societyId);
  return {
    requestId,
    ip: '',
    userAgent: '',
    society: s ?? { id: societyId, name: '', status: 'ACTIVE', timezone: DEFAULT_TZ, planKey: '' },
    permissions: new Set(),
    unitIds: [],
    unitLinks: [],
    actorRoleKey: 'system',
  };
}

// ------------------------------------------------------------------ errors
/** Foundation skeleton: every route handler and part-owned service throws this until its part fills it. */
export const notImplemented = (what: string): AppError =>
  new AppError(501, ERR.notImplemented, `${what}: not implemented in foundation (filled by its part)`);
/** A foundation service stub: keeps the name and signature the routes call; the part replaces the body. */
export const todo =
  <A extends unknown[], R>(name: string) =>
  async (..._args: A): Promise<R> => {
    throw notImplemented(name);
  };
export const stale = (): AppError =>
  new ConflictError(ERR.staleVersion, 'This record was changed by someone else. Reload and try again.');
export const invalidState = (message = 'This action is not allowed in the current status'): AppError =>
  new ConflictError(ERR.invalidState, message);
export const conflict = (code: string, message: string): AppError => new ConflictError(code, message);
export const unprocessable = (
  code: string,
  message: string,
  field?: string,
  extra?: Omit<FieldError, 'field' | 'message'>,
): AppError => new UnprocessableError(code, message, field ? [{ field, message, ...extra }] : undefined);
export const forbidden = (code: string, message: string): AppError => new AppError(403, code, message);
const nf = (code: string, what: string) => (): NotFoundError => new NotFoundError(code, `${what} not found`);
export const meetingNotFound = nf(ERR.meetingNotFound, 'Meeting');
export const resolutionNotFound = nf(ERR.resolutionNotFound, 'Resolution');
export const pollNotFound = nf(ERR.pollNotFound, 'Poll');
export const electionNotFound = nf(ERR.electionNotFound, 'Election');
export const candidateNotFound = nf(ERR.candidateNotFound, 'Candidate');
export const agendaItemNotFound = nf(ERR.agendaItemNotFound, 'Agenda item');
export const actionItemNotFound = nf(ERR.actionItemNotFound, 'Action item');
export const attendeeNotFound = nf(ERR.attendeeNotFound, 'Attendee');
export const rollEntryNotFound = nf(ERR.rollEntryNotFound, 'Roll entry');
export const notOfficer = (): AppError =>
  forbidden(ERR.notReturningOfficer, 'Only the returning officer of this election can do this');
/** Optimistic version check (every PATCH and state action, BR-22-85). */
export function checkVersion(row: { version: number }, version: number): void {
  if (row.version !== version) throw stale();
}

// ------------------------------------------------------------------ transactions and locks
/**
 * Writes run in `govTx` (READ COMMITTED, BR-22-75). Lock order across the module (deadlock rule): meeting → attendee → agenda item →
 * resolution → poll → poll option → poll roll row → election → candidate → election roll row. The casting transaction takes the poll /
 * election `FOR SHARE` and the roll row `FOR UPDATE`; the close / advance jobs take the poll / election `FOR UPDATE`.
 */
export const govTx = <T>(fn: (t: Transaction) => Promise<T>): Promise<T> =>
  sequelize.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED }, fn);

/** The row `FOR UPDATE` (this society; soft-deleted rows invisible) or the given `404`; with `version` → `409 STALE_VERSION`. */
export async function lockRow<M extends Model>(
  model: ModelStatic<M>,
  societyId: number,
  id: number,
  t: Transaction,
  notFound: () => AppError,
  o: { version?: number; share?: boolean } = {},
): Promise<M> {
  const row = await model.findOne({
    where: { id, societyId } as unknown as WhereOptions,
    transaction: t,
    lock: o.share ? t.LOCK.SHARE : t.LOCK.UPDATE,
  });
  if (!row) throw notFound();
  if (o.version !== undefined) checkVersion(row as unknown as { version: number }, o.version);
  return row;
}
/** The row (no lock) of this society or the given `404`. */
export async function findRow<M extends Model>(
  model: ModelStatic<M>,
  societyId: number,
  id: number,
  notFound: () => AppError,
  t?: Transaction,
): Promise<M> {
  const row = await model.findOne({ where: { id, societyId } as unknown as WhereOptions, transaction: t });
  if (!row) throw notFound();
  return row;
}
let savepointSeq = 0;
/** Runs `fn` in a SAVEPOINT of `t`: an error undoes only these writes and is re-thrown. */
export async function inSavepoint<T>(t: Transaction, fn: () => Promise<T>): Promise<T> {
  const name = `gov_sp_${++savepointSeq}`;
  await sequelize.query(`SAVEPOINT ${name}`, { transaction: t });
  try {
    const out = await fn();
    await sequelize.query(`RELEASE SAVEPOINT ${name}`, { transaction: t });
    return out;
  } catch (err) {
    await sequelize.query(`ROLLBACK TO SAVEPOINT ${name}`, { transaction: t });
    throw err;
  }
}
/** Raw `SELECT` with named replacements (lists, reports, jobs). */
export const selectRows = <T extends object>(
  sql: string,
  replacements: Record<string, unknown>,
  t?: Transaction,
) => sequelize.query<T>(sql, { replacements, type: QueryTypes.SELECT, transaction: t });
/** Raw write with named replacements; returns affected rows (BR-22-73 conditional updates, BR-22-75 counters). Never logs. */
export async function execRows(
  sql: string,
  replacements: Record<string, unknown>,
  t: Transaction,
): Promise<number> {
  const [res] = (await sequelize.query(sql, { replacements, transaction: t, logging: false })) as unknown as [
    { affectedRows?: number },
  ];
  return Number(res?.affectedRows ?? 0);
}

// ------------------------------------------------------------------ settings
const truthy = (v: unknown) => v === true || v === 'true' || v === 1;
const int = (v: unknown, d: number) => (v === undefined || v === null || v === '' ? d : Number(v));
const DEFAULT_QUORUM: Record<MeetingType, QuorumRule> = {
  AGM: { rule: 'LOWER_OF', fractionBp: 3333, fixed: 20 },
  SGM: { rule: 'LOWER_OF', fractionBp: 3333, fixed: 20 },
  COMMITTEE: { rule: 'MAJORITY' },
  SUB_COMMITTEE: { rule: 'MAJORITY' },
};
/** Section 7.11 settings with module 08 defaults applied. */
export async function governanceSettings(societyId: number): Promise<GovernanceSettings> {
  const r = (await settings.getMany(societyId, Object.values(SETTING) as never)) as Record<string, unknown>;
  const g = (k: keyof typeof SETTING) => r[SETTING[k]];
  const bool = (k: keyof typeof SETTING, d: boolean) => (g(k) === undefined ? d : truthy(g(k)));
  return {
    noticeDaysAgm: int(g('noticeDaysAgm'), 14),
    noticeDaysSgm: int(g('noticeDaysSgm'), 14),
    noticeDaysCommittee: int(g('noticeDaysCommittee'), 3),
    noticeDaysSubCommittee: int(g('noticeDaysSubCommittee'), 1),
    noticeDaysAdjourned: int(g('noticeDaysAdjourned'), 7),
    shortNoticeCommittee: bool('shortNoticeCommittee', false),
    agmDueMonths: int(g('agmDueMonths'), 6),
    tenantsMayVote: bool('tenantsMayVote', false),
    defaultVoteBasis: g('defaultVoteBasis') === 'MEMBER' ? 'MEMBER' : 'UNIT',
    quorumRules: {
      ...DEFAULT_QUORUM,
      ...((g('quorumRules') as Record<MeetingType, QuorumRule> | undefined) ?? {}),
    },
    quorumWaitMinutes: int(g('quorumWaitMinutes'), 30),
    adjournedQuorum: g('adjournedQuorum') === 'NONE' ? 'NONE' : 'SAME',
    specialMajority: g('specialMajority') === 'THREE_QUARTERS' ? 'THREE_QUARTERS' : 'TWO_THIRDS',
    chairCastingVote: bool('chairCastingVote', true),
    proxyMeetings: bool('proxyMeetings', false),
    proxyElections: bool('proxyElections', false),
    proxyDeadlineHours: int(g('proxyDeadlineHours'), 24),
    proxyMaxPerHolder: int(g('proxyMaxPerHolder'), 2),
    proxyCountsForQuorum: bool('proxyCountsForQuorum', false),
    qrTokenSeconds: int(g('qrTokenSeconds'), 60),
    meetingReminderHours: Array.isArray(g('meetingReminderHours'))
      ? (g('meetingReminderHours') as number[]).map(Number)
      : [24, 1],
    minutesApprovalDays: int(g('minutesApprovalDays'), 30),
    minutesVisibleToMembers: bool('minutesVisibleToMembers', true),
    actionReminderDays: int(g('actionReminderDays'), 2),
    actionEscalationDays: int(g('actionEscalationDays'), 7),
    anonymousMinBallots: int(g('anonymousMinBallots'), 5),
    formalVoteReauth: bool('formalVoteReauth', true),
    maxDuesPaise: int(g('maxDuesPaise'), 0),
    electionMinStageHours: int(g('electionMinStageHours'), 24),
  };
}
/** Module 08 committee keys this module reads (BR-22-56 strength, BR-22-59 ownersOnly, term years). */
export async function committeeRules(
  societyId: number,
): Promise<{ minStrength: number; maxStrength: number; ownersOnly: boolean; maxTermYears: number }> {
  const r = (await settings.getMany(societyId, Object.values(COMMITTEE_SETTING) as never)) as Record<
    string,
    unknown
  >;
  return {
    minStrength: int(r[COMMITTEE_SETTING.minStrength], 3),
    maxStrength: int(r[COMMITTEE_SETTING.maxStrength], 25),
    ownersOnly:
      r[COMMITTEE_SETTING.ownersOnly] === undefined ? true : truthy(r[COMMITTEE_SETTING.ownersOnly]),
    maxTermYears: int(r[COMMITTEE_SETTING.maxTermYears], 5),
  };
}

// ------------------------------------------------------------------ re-authentication (BR-22-81)
/** `401 REAUTH_REQUIRED` unless the caller authenticated within the step-up window (formal poll or election ballot with `formalVoteReauth`). */
export async function assertRecentAuth(ctx: Ctx): Promise<void> {
  const s = ctx.session;
  if (!s) throw new AppError(401, 'UNAUTHENTICATED', 'Sign in to continue');
  const window = await stepUpMinutesFor(s.clientApp, s.activeSocietyId);
  if (s.amr.includes('PIN') || nowMs() - s.authTime.getTime() > window * 60_000)
    throw new AppError(401, ERR.reauthRequired, 'Confirm it is you to continue');
}

// ------------------------------------------------------------------ audit (9.3)
/** Keys that must never appear in a ballot audit row (BR-22-79). */
const BALLOT_FORBIDDEN = /choice|option|candidate|count|tally/i;
/** One 9.3 audit row in `t` (system actor for jobs and hooks). Pass plain snapshots; ballot actions are checked for choice data. */
export async function auditGov(
  ctx: Ctx,
  t: Transaction | null,
  input: {
    action: string;
    entityType: string;
    entityId: number | string;
    entityLabel?: string | null;
    before?: unknown;
    after?: unknown;
    reason?: string | null;
  },
): Promise<void> {
  if (
    input.action.endsWith('.vote_cast') ||
    input.action.endsWith('.ballot_cast') ||
    input.action.endsWith('.vote_changed')
  ) {
    const keys = [input.before, input.after].flatMap(o => (o && typeof o === 'object' ? Object.keys(o) : []));
    if (keys.some(k => BALLOT_FORBIDDEN.test(k)))
      throw new Error('governance: a ballot audit row must not hold a choice (BR-22-79)');
  }
  await audit(
    ctx,
    { ...input, entityId: input.entityId as never, societyId: societyIdOf(ctx) },
    t ?? undefined,
  );
}
/** A plain copy of a row for audit `before` / `after` (generated keys and minutes text dropped; never a ballot choice). */
const DROP = new Set([
  'quorumUnitKey',
  'activeSeqKey',
  'attachedKey',
  'activeKey',
  'minutesText',
  'choiceOptionIds',
]);
export function snapshot(
  row: { get(o: { plain: true }): object } | Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (!row) return null;
  const plain =
    typeof (row as { get?: unknown }).get === 'function'
      ? ((row as { get(o: { plain: true }): object }).get({ plain: true }) as Record<string, unknown>)
      : (row as Record<string, unknown>);
  return Object.fromEntries(Object.entries(plain).filter(([k]) => !DROP.has(k)));
}

// ------------------------------------------------------------------ after-commit side effects
/** Realtime after commit (9.4): payloads carry ids, states and counts only, never names or choices. */
export function emitAfterCommit(
  t: Transaction,
  room: string,
  event: string,
  payload: Record<string, unknown>,
): void {
  t.afterCommit(() => emitToRoom(room, event, payload));
}
const isCtx = (o: GovernanceNotifyOptions | Ctx): o is Ctx => 'requestId' in o;
/** Options of `notifyAfterCommit`: `societyId` is REQUIRED (module 16 refuses SOCIETY templates without it). */
export type GovernanceNotifyOptions = NotifyOptions & { societyId: number };
/**
 * `notify()` of module 16 after commit; a failure is logged and never fails the write. The 5th argument is the options (`{ societyId }`
 * required) or the request / system `ctx` (its society). Data never names who voted or what anyone chose (section 10).
 */
export function notifyAfterCommit(
  t: Transaction,
  templateKey: string,
  recipients: Recipient[],
  data: Record<string, unknown>,
  optsOrCtx: GovernanceNotifyOptions | Ctx,
): void {
  if (!recipients.length) return;
  const opts: NotifyOptions = isCtx(optsOrCtx) ? { societyId: societyIdOf(optsOrCtx) } : optsOrCtx;
  if (!opts.societyId) {
    logger.error({ templateKey }, 'governance notify skipped: no societyId');
    return;
  }
  t.afterCommit(async () => {
    try {
      await notify(templateKey, recipients, data, opts);
    } catch (err) {
      logger.error({ err, templateKey }, 'governance notify failed');
    }
  });
}
