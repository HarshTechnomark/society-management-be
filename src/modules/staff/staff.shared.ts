import { Op, QueryTypes, Transaction } from 'sequelize';
import {
  DomesticHelp,
  DomesticHelpUnit,
  LocationNode,
  SocietyStaff,
  StaffAttendance,
  StaffShift,
  StaffVerification,
  Unit,
  User,
  sequelize,
} from '../../models';
import { now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import { emitToRoom } from '../../lib/realtime';
import { audit } from '../../utils/audit';
import { AppError, NotFoundError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { getSocietyInfo } from '../access-control/access-control.access';
import { usersWithPermission } from '../access-control/access-control.public';
import { notify, type NotifyOptions, type Recipient } from '../communication/communication.public';
import { residents } from '../residents/residents.public';
import { locations, settings, units } from '../society-setup/society-setup.public';
import type { UnitDto } from '../society-setup/society-setup.types';
import { drawPasscode, sealPasscode } from './staff.credentials';
import { ERR, LIMITS, OPEN_LINK_STATUSES, RT, SETTING, roomAdmin, type PersonType } from './staff.constants';
import { staffPorts } from './staff.ports';
import { maskMobile } from './staff.rules';
import { DEFAULT_TZ, todayIn } from './staff.time';
import type { StaffSettings } from './staff.types';

/** Helpers shared by the foundation and the parts: context, settings, locks (BR-20-38 order), loaders, recipients, after-commit side effects. */

// ------------------------------------------------------------------ context
export function societyIdOf(ctx: Ctx): number {
  const id = ctx.society?.id;
  if (!id) throw new Error('staff: the context carries no society');
  return id;
}
/** The society time zone (dates are society local). */
export const tzOf = (ctx: Ctx): string => ctx.society?.timezone || DEFAULT_TZ;
/** Society-local today for the caller's society. */
export const todayOf = (ctx: Ctx): string => todayIn(now(), tzOf(ctx));
export const userIdOf = (ctx: Ctx): number | null => ctx.user?.id ?? null;
/** A context for jobs and hooks acting on one society (system actor, no user; audit `actorRole 'system'`). */
export async function societyCtx(societyId: number, requestId = 'staff-job'): Promise<Ctx> {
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
export const stale = (): AppError =>
  new AppError(409, ERR.staleVersion, 'This record was changed by someone else. Reload and try again.');
const nf = (code: string, what: string) => (): NotFoundError => new NotFoundError(code, `${what} not found`);
export const staffNotFound = nf(ERR.staffNotFound, 'Staff member');
export const helpNotFound = nf(ERR.helpNotFound, 'Domestic help');
export const linkNotFound = nf(ERR.linkNotFound, 'Help link');
export const shiftNotFound = nf(ERR.shiftNotFound, 'Shift');
export const attendanceNotFound = nf(ERR.attendanceNotFound, 'Visit');
export const leaveNotFound = nf(ERR.leaveNotFound, 'Leave');
export const absenceNotFound = nf(ERR.absenceNotFound, 'Absence');
export const verificationNotFound = nf(ERR.verificationNotFound, 'Verification record');
export const reviewNotFound = nf(ERR.reviewNotFound, 'Review');
export const unitNotFound = nf(ERR.unitNotFound, 'Unit');
export const locationNotFound = nf(ERR.locationNotFound, 'Location');
/** BR-20-22: never says why (other society, old version, bad mac, unknown passcode). */
export const credentialNotRecognised = (): NotFoundError =>
  new NotFoundError(ERR.credentialNotRecognised, 'This card or passcode is not recognised');
/** `404` of a person by type. */
export const personNotFound = (t: PersonType): NotFoundError =>
  t === 'STAFF' ? staffNotFound() : helpNotFound();
/** Optimistic version check (every PATCH and state action). */
export function checkVersion(row: { version: number }, version: number): void {
  if (row.version !== version) throw stale();
}

// ------------------------------------------------------------------ transactions and locks
/**
 * Writes run in `staffTx` (READ COMMITTED, so reads after a row lock see the latest committed rows) and lock in this order (BR-20-38): the
 * person row (`lockStaff` / `lockHelp`), then shifts, then attendance rows. Link limits (BR-20-16) are checked only with the help locked.
 */
export const staffTx = <T>(fn: (t: Transaction) => Promise<T>): Promise<T> =>
  sequelize.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED }, fn);

interface LockOpts {
  version?: number;
}
/** The staff row `FOR UPDATE` (not deleted, this society) or `404 STAFF_NOT_FOUND`; optional `version` → `409 STALE_VERSION`. */
export async function lockStaff(
  societyId: number,
  id: number,
  t: Transaction,
  o: LockOpts = {},
): Promise<SocietyStaff> {
  const row = await SocietyStaff.findOne({ where: { id, societyId }, transaction: t, lock: t.LOCK.UPDATE });
  if (!row) throw staffNotFound();
  if (o.version !== undefined) checkVersion(row, o.version);
  return row;
}
/** The help row `FOR UPDATE` (not deleted, this society) or `404 HELP_NOT_FOUND`. */
export async function lockHelp(
  societyId: number,
  id: number,
  t: Transaction,
  o: LockOpts = {},
): Promise<DomesticHelp> {
  const row = await DomesticHelp.findOne({ where: { id, societyId }, transaction: t, lock: t.LOCK.UPDATE });
  if (!row) throw helpNotFound();
  if (o.version !== undefined) checkVersion(row, o.version);
  return row;
}
/**
 * A link `FOR UPDATE` or `404 HELP_LINK_NOT_FOUND`. `unitIds` (resident routes) limits it to the caller's units (BR-20-17, T20-22). Lock the help
 * first when the link's status or the help's link counts change.
 */
export async function lockLink(
  societyId: number,
  linkId: number,
  t: Transaction,
  o: LockOpts & { unitIds?: readonly number[] } = {},
): Promise<DomesticHelpUnit> {
  const row = await DomesticHelpUnit.findOne({
    where: { id: linkId, societyId },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (!row || (o.unitIds && !o.unitIds.includes(row.unitId))) throw linkNotFound();
  if (o.version !== undefined) checkVersion(row, o.version);
  return row;
}
export async function lockShift(
  societyId: number,
  id: number,
  t: Transaction,
  o: LockOpts = {},
): Promise<StaffShift> {
  const row = await StaffShift.findOne({ where: { id, societyId }, transaction: t, lock: t.LOCK.UPDATE });
  if (!row) throw shiftNotFound();
  if (o.version !== undefined) checkVersion(row, o.version);
  return row;
}
/** A VISIT row (`404 ATTENDANCE_NOT_FOUND`) or a LEAVE row (`recordType: 'LEAVE'` → `404 LEAVE_NOT_FOUND`) `FOR UPDATE`. */
export async function lockAttendance(
  societyId: number,
  id: number,
  t: Transaction,
  o: LockOpts & { recordType?: 'VISIT' | 'LEAVE' } = {},
): Promise<StaffAttendance> {
  const recordType = o.recordType ?? 'VISIT';
  const row = await StaffAttendance.findOne({
    where: { id, societyId, recordType },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (!row) throw recordType === 'VISIT' ? attendanceNotFound() : leaveNotFound();
  if (o.version !== undefined) checkVersion(row, o.version);
  return row;
}
export async function lockVerification(
  societyId: number,
  id: number,
  t: Transaction,
  o: LockOpts = {},
): Promise<StaffVerification> {
  const row = await StaffVerification.findOne({
    where: { id, societyId },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (!row) throw verificationNotFound();
  if (o.version !== undefined) checkVersion(row, o.version);
  return row;
}
/** `units.lockActive` (404 `UNIT_NOT_FOUND` for unknown, archived or other society). */
export async function lockUnit(societyId: number, unitId: number, t: Transaction): Promise<UnitDto> {
  try {
    return await units.lockActive(societyId, unitId, t);
  } catch (err) {
    if (err instanceof AppError && err.status === 404) throw unitNotFound();
    throw err;
  }
}

// ------------------------------------------------------------------ settings (7.7)
const SETTING_KEYS = Object.entries(SETTING) as [keyof StaffSettings, string][];
/** The 14 settings of 7.7 with module 08 defaults applied. */
export async function staffSettings(societyId: number): Promise<StaffSettings> {
  const raw = (await settings.getMany(societyId, SETTING_KEYS.map(([, v]) => v) as never)) as Record<
    string,
    unknown
  >;
  return Object.fromEntries(SETTING_KEYS.map(([k, v]) => [k, raw[v]])) as unknown as StaffSettings;
}

// ------------------------------------------------------------------ credentials (BR-20-21)
/**
 * A passcode unused among the table's active records of the society, sealed for storage. Retries up to 10 draws, then `500 INTERNAL_ERROR`
 * (the unique key `passcodeActiveKey` still guards a race). Returns the clear passcode only for the caller's response (never log or audit it).
 */
export async function newPasscode(
  t: Transaction,
  societyId: number,
  personType: PersonType,
): Promise<{ passcode: string; passcodeLookup: string; passcodeEnc: Buffer }> {
  for (let i = 0; i < LIMITS.passcodeRetries; i++) {
    const passcode = drawPasscode(personType);
    const sealed = sealPasscode(societyId, passcode);
    const taken =
      personType === 'STAFF'
        ? await SocietyStaff.count({
            where: { societyId, passcodeLookup: sealed.passcodeLookup, status: { [Op.ne]: 'EXITED' } },
            transaction: t,
          })
        : await DomesticHelp.count({
            where: { societyId, passcodeLookup: sealed.passcodeLookup, status: { [Op.ne]: 'REJECTED' } },
            transaction: t,
          });
    if (!taken) return { passcode, ...sealed };
  }
  throw new AppError(500, ERR.internalError, 'Could not issue a passcode. Try again.');
}

// ------------------------------------------------------------------ loaders
/** Person ids (of `ids`) with an open visit now (8.2 / 8.9 `insideNow`). */
export async function insideSets(
  societyId: number,
  personType: PersonType,
  ids: readonly number[],
  t?: Transaction,
): Promise<Map<number, { visitId: number; inAt: Date }>> {
  const out = new Map<number, { visitId: number; inAt: Date }>();
  if (!ids.length) return out;
  const col = personType === 'STAFF' ? 'staffId' : 'domesticHelpId';
  const rows = await StaffAttendance.findAll({
    where: {
      societyId,
      recordType: 'VISIT',
      personType,
      [col]: { [Op.in]: [...new Set(ids)] },
      outAt: null,
      voidedAt: null,
    },
    attributes: ['id', 'staffId', 'domesticHelpId', 'inAt'],
    transaction: t,
  });
  for (const r of rows)
    out.set(Number(personType === 'STAFF' ? r.staffId : r.domesticHelpId), { visitId: r.id, inAt: r.inAt! });
  return out;
}
/** Non-ended links (PENDING_APPROVAL, ACTIVE) per help, newest first. */
export async function openLinksOf(
  societyId: number,
  helpIds: readonly number[],
  t?: Transaction,
): Promise<Map<number, DomesticHelpUnit[]>> {
  const out = new Map<number, DomesticHelpUnit[]>();
  if (!helpIds.length) return out;
  const rows = await DomesticHelpUnit.findAll({
    where: {
      societyId,
      domesticHelpId: { [Op.in]: [...new Set(helpIds)] },
      status: { [Op.in]: [...OPEN_LINK_STATUSES] },
    },
    order: [['id', 'DESC']],
    transaction: t,
  });
  for (const r of rows) out.set(r.domesticHelpId, [...(out.get(r.domesticHelpId) ?? []), r]);
  return out;
}
/** BR-20-16 counts with the help locked: non-ended links of the help, of the unit, and whether the pair is already linked. */
export async function linkCounts(
  societyId: number,
  helpId: number,
  unitId: number,
  t: Transaction,
): Promise<{ helpOpenLinks: number; unitOpenLinks: number; alreadyLinked: boolean }> {
  const open = { [Op.in]: [...OPEN_LINK_STATUSES] };
  const [helpOpenLinks, unitOpenLinks, pair] = await Promise.all([
    DomesticHelpUnit.count({ where: { societyId, domesticHelpId: helpId, status: open }, transaction: t }),
    DomesticHelpUnit.count({ where: { societyId, unitId, status: open }, transaction: t }),
    DomesticHelpUnit.count({
      where: { societyId, unitId, domesticHelpId: helpId, status: open },
      transaction: t,
    }),
  ]);
  return { helpOpenLinks, unitOpenLinks, alreadyLinked: pair > 0 };
}
/** BR-20-37 / BR-20-36: APPROVED help absences covering `date`, by help id. */
export async function helpsOnAbsence(
  societyId: number,
  helpIds: readonly number[],
  date: string,
  t?: Transaction,
): Promise<Set<number>> {
  if (!helpIds.length) return new Set();
  const rows = await StaffAttendance.findAll({
    where: {
      societyId,
      recordType: 'LEAVE',
      personType: 'HELP',
      leaveStatus: 'APPROVED',
      domesticHelpId: { [Op.in]: [...new Set(helpIds)] },
      leaveFrom: { [Op.lte]: date },
      leaveTo: { [Op.gte]: date },
    },
    attributes: ['domesticHelpId'],
    transaction: t,
  });
  return new Set(rows.map(r => Number(r.domesticHelpId)));
}
async function idMap<T>(
  ids: readonly (number | null | undefined)[],
  load: (want: number[]) => Promise<[number, T][]>,
): Promise<Map<number, T>> {
  const want = [...new Set(ids.filter((x): x is number => !!x))];
  if (!want.length) return new Map();
  return new Map(await load(want));
}
export const unitLabels = (societyId: number, ids: readonly (number | null | undefined)[], t?: Transaction) =>
  idMap<string>(ids, async want =>
    (
      await Unit.findAll({
        where: { societyId, id: { [Op.in]: want } },
        attributes: ['id', 'label'],
        transaction: t,
      })
    ).map(r => [r.id!, r.label]),
  );
export const userNames = (ids: readonly (number | null | undefined)[], t?: Transaction) =>
  idMap<string>(ids, async want =>
    (
      await User.findAll({ where: { id: { [Op.in]: want } }, attributes: ['id', 'name'], transaction: t })
    ).map(r => [r.id!, r.name ?? 'User']),
  );
/** Module 08 path labels (`Main gate`) of location nodes. */
export async function locationLabels(
  societyId: number,
  ids: readonly (number | null | undefined)[],
): Promise<Map<number, string>> {
  const want = [...new Set(ids.filter((x): x is number => !!x))];
  const out = new Map<number, string>();
  for (const id of want) {
    const n = await locations.get(societyId, id);
    if (n) out.set(id, n.pathLabel);
  }
  return out;
}
/** 8.24: an ACTIVE gate node of the society (module 08 `locations.listGates`), else `404 LOCATION_NOT_FOUND`. */
export async function assertGateNode(
  societyId: number,
  nodeId: number,
): Promise<{ id: number; pathLabel: string }> {
  const gates = await locations.listGates(societyId);
  const g = gates.find(x => x.id === nodeId);
  if (!g) throw locationNotFound();
  return { id: g.id, pathLabel: g.pathLabel };
}
/** 8.16: an ACTIVE location node of the society (any type; a post), else `404 LOCATION_NOT_FOUND`. Returns its path label. */
export async function assertPostNode(societyId: number, nodeId: number, t?: Transaction): Promise<string> {
  const n = await LocationNode.findOne({ where: { id: nodeId, societyId }, transaction: t });
  if (!n || n.status !== 'ACTIVE') throw locationNotFound();
  return (await locations.get(societyId, nodeId))?.pathLabel ?? n.name;
}

// ------------------------------------------------------------------ recipients (section 10)
/** "Unit residents": `residents.listForUnit` entries with `isResiding` and a login, as user ids. */
export async function unitResidentUserIds(societyId: number, unitId: number): Promise<number[]> {
  const links = await residents.listForUnit(societyId, unitId);
  return [...new Set(links.filter(l => l.isResiding && l.canLogin && l.userId).map(l => l.userId!))];
}
/** BR-20-17: whether `userId` resides in the unit (`residents.listForUnit`, `isResiding`). */
export async function residesIn(societyId: number, unitId: number, userId: number): Promise<boolean> {
  const links = await residents.listForUnit(societyId, unitId);
  return links.some(l => l.isResiding && l.userId === userId);
}
/** Active members with a permission (`usersWithPermission`). */
export const membersWith = (societyId: number, permission: string): Promise<number[]> =>
  usersWithPermission(societyId, permission);
/** The staff member's login user (null without `loginRoleKey`), for `staff.shift_changed`, `roster_published`, `leave_decided`. */
export const staffLoginUserId = (s: { userId: number | null; loginRoleKey: string | null }): number | null =>
  s.loginRoleKey && s.userId ? s.userId : null;
export const toRecipients = (ids: readonly (number | null | undefined)[]): Recipient[] =>
  [...new Set(ids.filter((x): x is number => !!x))].map(userId => ({ userId }));

// ------------------------------------------------------------------ audit (9.2)
/** Never in audit rows (section 13): passcodes, macs, codes; phones are masked. */
const SECRET = new Set(['passcodeLookup', 'passcodeEnc', 'qrPayload', 'passcode', 'checkinCode']);
const PHONES = new Set(['mobile', 'emergencyContactMobile']);
const GENERATED = new Set([
  'mobileActiveKey',
  'codeActiveKey',
  'passcodeActiveKey',
  'userActiveKey',
  'activeUnitKey',
  'openStaffKey',
  'openHelpKey',
  'currentStaffKey',
  'currentHelpKey',
]);
/** A plain copy of a row (or object) for audit `before`/`after`: secrets dropped, phones masked. */
export function snapshot(
  row: { get(o: { plain: true }): object } | Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (!row) return null;
  const plain =
    typeof (row as { get?: unknown }).get === 'function'
      ? ((row as { get(o: { plain: true }): object }).get({ plain: true }) as Record<string, unknown>)
      : (row as Record<string, unknown>);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(plain)) {
    if (SECRET.has(k) || GENERATED.has(k)) continue;
    out[k] = PHONES.has(k) && typeof v === 'string' ? maskMobile(v) : v;
  }
  return out;
}
/** Writes one 9.2 audit row in `t` (system actor for jobs and hooks). Pass `snapshot()`s, never raw rows. */
export async function auditStaff(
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
  await audit(
    ctx,
    { ...input, entityId: input.entityId as never, societyId: societyIdOf(ctx) },
    t ?? undefined,
  );
}

// ------------------------------------------------------------------ after-commit side effects (never inside the transaction)
export function emitAfterCommit(
  t: Transaction,
  room: string,
  event: string,
  payload: Record<string, unknown>,
): void {
  t.afterCommit(() => emitToRoom(room, event, payload));
}
const isCtx = (o: StaffNotifyOptions | Ctx): o is Ctx => 'requestId' in o;
/** Options of `notifyAfterCommit`: `societyId` is REQUIRED (module 16 refuses SOCIETY templates without it). */
export type StaffNotifyOptions = NotifyOptions & { societyId: number };
/**
 * `notify()` of module 16 after commit; a failure is logged and never fails the write. The 5th argument is either the options (with `societyId`)
 * or the request/system `ctx`, from which `societyId` is derived, so no call can miss it.
 */
export function notifyAfterCommit(
  t: Transaction,
  templateKey: string,
  recipients: Recipient[],
  data: Record<string, unknown>,
  optsOrCtx: StaffNotifyOptions | Ctx,
): void {
  if (!recipients.length) return;
  const opts: NotifyOptions = isCtx(optsOrCtx) ? { societyId: societyIdOf(optsOrCtx) } : optsOrCtx;
  if (!opts.societyId) {
    logger.error({ templateKey }, 'staff notify skipped: no societyId');
    return;
  }
  t.afterCommit(async () => {
    try {
      await notify(templateKey, recipients, data, opts);
    } catch (err) {
      logger.error({ err, templateKey }, 'staff notify failed');
    }
  });
}
/** 8.26: module 24 `reportsCache.touch(societyId, 'staff')` after every committed attendance write (T20-49); never throws. */
export function touchReports(t: Transaction, societyId: number): void {
  t.afterCommit(async () => {
    try {
      await staffPorts().reportsCache.touch(societyId, 'staff');
    } catch (err) {
      logger.warn({ err, societyId }, 'staff reportsCache.touch failed');
    }
  });
}
/** Help with status PENDING_APPROVAL (9.3 `staff.help.pending_changed { pendingCount }`). */
export const pendingHelpCount = (societyId: number, t?: Transaction): Promise<number> =>
  DomesticHelp.count({ where: { societyId, status: 'PENDING_APPROVAL' }, transaction: t });
/** 9.3 `staff.help.pending_changed` to the admin room after commit (count read after commit). */
export function pendingChangedAfterCommit(t: Transaction, societyId: number): void {
  t.afterCommit(async () => {
    try {
      emitToRoom(roomAdmin(societyId), RT.pendingChanged, {
        pendingCount: await pendingHelpCount(societyId),
      });
    } catch (err) {
      logger.warn({ err, societyId }, 'staff pending count failed');
    }
  });
}
let savepointSeq = 0;
/**
 * Runs `fn` in a SAVEPOINT of `t` (another module's transaction): an error undoes only this module's writes and is re-thrown. After-commit
 * callbacks queued inside still run when the outer transaction commits, so queue side effects only after `fn`'s writes succeeded.
 */
export async function inSavepoint<T>(t: Transaction, fn: () => Promise<T>): Promise<T> {
  const name = `staff_sp_${++savepointSeq}`;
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
/** Raw `SELECT` helper with replacements (reports and jobs). */
export const selectRows = <T extends object>(
  sql: string,
  replacements: Record<string, unknown>,
  t?: Transaction,
) => sequelize.query<T>(sql, { replacements, type: QueryTypes.SELECT, transaction: t });
