import { QueryTypes, Transaction, type Model, type ModelStatic, type WhereOptions } from 'sequelize';
import { sequelize } from '../../models';
import { now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import { emitToRoom } from '../../lib/realtime';
import { audit } from '../../utils/audit';
import { AppError, ConflictError, NotFoundError, UnprocessableError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { getSocietyInfo } from '../access-control/access-control.access';
import { notify, type NotifyOptions, type Recipient } from '../communication/communication.public';
import { settings } from '../society-setup/society-setup.public';
import { ERR, GST_INPUT_CLAIMABLE_SETTING, SETTING } from './vendors.constants';
import { vendorsPorts } from './vendors.ports';
import { DEFAULT_TZ, todayIn } from './vendors.time';
import type { VendorsSettings } from './vendors.types';

/** Helpers shared by the foundation and the parts: context, errors, transactions, locks, settings, audit, after-commit side effects. */

// ------------------------------------------------------------------ context
export function societyIdOf(ctx: Ctx): number {
  const id = ctx.society?.id;
  if (!id) throw new Error('vendors: the context carries no society');
  return id;
}
export const tzOf = (ctx: Ctx): string => ctx.society?.timezone || DEFAULT_TZ;
/** Society-local today for the caller's society. */
export const todayOf = (ctx: Ctx): string => todayIn(now(), tzOf(ctx));
export const userIdOf = (ctx: Ctx): number | null => ctx.user?.id ?? null;
/** A context for jobs and hooks acting on one society (system actor; audit `actorRole 'system'`). */
export async function societyCtx(societyId: number, requestId = 'vendors-job'): Promise<Ctx> {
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
export const stale = (): AppError =>
  new ConflictError(ERR.staleVersion, 'This record was changed by someone else. Reload and try again.');
export const invalidState = (message = 'This action is not allowed in the current status'): AppError =>
  new ConflictError(ERR.invalidState, message);
export const unprocessable = (code: string, message: string, field?: string): AppError =>
  new UnprocessableError(code, message, field ? [{ field, message }] : undefined);
const nf = (code: string, what: string) => (): NotFoundError => new NotFoundError(code, `${what} not found`);
export const vendorNotFound = nf(ERR.vendorNotFound, 'Vendor');
export const contractNotFound = nf(ERR.contractNotFound, 'Contract');
export const purchaseOrderNotFound = nf(ERR.purchaseOrderNotFound, 'Purchase order');
export const billNotFound = nf(ERR.billNotFound, 'Vendor bill');
export const assetNotFound = nf(ERR.assetNotFound, 'Asset');
export const scheduleNotFound = nf(ERR.scheduleNotFound, 'Maintenance schedule');
export const workOrderNotFound = nf(ERR.workOrderNotFound, 'Work order');
export const meterNotFound = nf(ERR.meterNotFound, 'Meter');
export const readingNotFound = nf(ERR.readingNotFound, 'Reading');
export const locationNotFound = nf(ERR.locationNotFound, 'Location');
export const unitNotFound = nf(ERR.unitNotFound, 'Unit');
export const staffNotFound = nf(ERR.staffNotFound, 'Staff member');
export const checklistTemplateNotFound = nf(ERR.checklistTemplateNotFound, 'Checklist template');
/** Optimistic version check (every PATCH and state action). */
export function checkVersion(row: { version: number }, version: number): void {
  if (row.version !== version) throw stale();
}

// ------------------------------------------------------------------ transactions and locks
/**
 * Writes run in `vendorsTx` (READ COMMITTED: reads after a row lock see the latest committed rows). Lock order across the module (deadlock rule):
 * vendor → contract → purchase order → bill → asset → schedule → work order → meter → reading. A part never locks "upwards" after a lower row.
 */
export const vendorsTx = <T>(fn: (t: Transaction) => Promise<T>): Promise<T> =>
  sequelize.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED }, fn);

/**
 * The row `FOR UPDATE` (this society; soft-deleted rows of paranoid models are invisible) or the given `404`; with `version` → `409 STALE_VERSION`.
 * Example: `lockRow(Vendor, societyId, id, t, vendorNotFound, { version })`.
 */
export async function lockRow<M extends Model>(
  model: ModelStatic<M>,
  societyId: number,
  id: number,
  t: Transaction,
  notFound: () => AppError,
  o: { version?: number } = {},
): Promise<M> {
  const row = await model.findOne({
    where: { id, societyId } as unknown as WhereOptions,
    transaction: t,
    lock: t.LOCK.UPDATE,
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
/** Runs `fn` in a SAVEPOINT of `t`: an error undoes only these writes and is re-thrown (bulk approve, hooks called inside other modules' tx). */
export async function inSavepoint<T>(t: Transaction, fn: () => Promise<T>): Promise<T> {
  const name = `vendors_sp_${++savepointSeq}`;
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
/** Raw `SELECT` with replacements (lists, reports, jobs). */
export const selectRows = <T extends object>(
  sql: string,
  replacements: Record<string, unknown>,
  t?: Transaction,
) => sequelize.query<T>(sql, { replacements, type: QueryTypes.SELECT, transaction: t });

// ------------------------------------------------------------------ settings
const truthy = (v: unknown) => v === true || v === 'true' || v === 1;
/** Section 17 settings with module 08 defaults applied. */
export async function vendorsSettings(societyId: number): Promise<VendorsSettings> {
  const keys = [...Object.values(SETTING), GST_INPUT_CLAIMABLE_SETTING];
  const raw = (await settings.getMany(societyId, keys as never)) as Record<string, unknown>;
  const days = String(raw[SETTING.contractReminderDays] ?? '60,30,7')
    .split(',')
    .map(Number)
    .filter(n => Number.isInteger(n) && n > 0);
  return {
    kycBlockOnExpiry: truthy(raw[SETTING.kycBlockOnExpiry]),
    minQuotations: Number(raw[SETTING.minQuotations] ?? 3),
    quotationsRequiredAbovePaise: Number(raw[SETTING.quotationsRequiredAbovePaise] ?? 2_500_000),
    billVarianceTolerancePct: String(raw[SETTING.billVarianceTolerancePct] ?? '2.0000'),
    billVarianceToleranceMaxPaise: Number(raw[SETTING.billVarianceToleranceMaxPaise] ?? 50_000),
    contractReminderDays: [...new Set(days)].sort((a, b) => b - a),
    workOrderSignOffRequired:
      raw[SETTING.workOrderSignOffRequired] === undefined
        ? true
        : truthy(raw[SETTING.workOrderSignOffRequired]),
    readingPhotoRequired:
      raw[SETTING.readingPhotoRequired] === undefined ? true : truthy(raw[SETTING.readingPhotoRequired]),
    highConsumptionFactor: String(raw[SETTING.highConsumptionFactor] ?? '3.0000'),
    gstInputClaimable: truthy(raw[GST_INPUT_CLAIMABLE_SETTING]),
  };
}

// ------------------------------------------------------------------ audit
/** Never in audit rows or logs (13): encrypted numbers, hashes; generated columns are noise. */
const SECRET = new Set([
  'bankAccountNumberEnc',
  'pendingBankAccountNumberEnc',
  'bankAccountHash',
  'pendingBankAccountHash',
]);
const GENERATED = new Set([
  'gstinKey',
  'vendorInvoiceNoKey',
  'outstandingPaise',
  'billableKey',
  'readingDateKey',
]);
const PHONES = new Set(['mobile', 'altMobile']);
export const maskMobile = (m: string | null | undefined): string | null =>
  m ? `${m.slice(0, 2)}XXXXX${m.slice(-3)}` : null;
/** `XXXXXX` + last 4 (BR-21-6). */
export const maskAccount = (last4: string | null | undefined): string | null =>
  last4 ? `XXXXXX${last4}` : null;
/** A plain copy of a row for audit `before`/`after`: secrets dropped, phones masked. */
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
/** One 9.2 audit row in `t` (system actor for jobs and hooks). Pass `snapshot()`s, never raw rows. */
export async function auditVendors(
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

// ------------------------------------------------------------------ after-commit side effects
export function emitAfterCommit(
  t: Transaction,
  room: string,
  event: string,
  payload: Record<string, unknown>,
): void {
  t.afterCommit(() => emitToRoom(room, event, payload));
}
const isCtx = (o: VendorsNotifyOptions | Ctx): o is Ctx => 'requestId' in o;
/** Options of `notifyAfterCommit`: `societyId` is REQUIRED (module 16 refuses SOCIETY templates without it). */
export type VendorsNotifyOptions = NotifyOptions & { societyId: number };
/**
 * `notify()` of module 16 after commit; a failure is logged and never fails the write. The 5th argument is the options (with `societyId`) or the
 * request/system `ctx`, from which `societyId` is derived.
 */
export function notifyAfterCommit(
  t: Transaction,
  templateKey: string,
  recipients: Recipient[],
  data: Record<string, unknown>,
  optsOrCtx: VendorsNotifyOptions | Ctx,
): void {
  if (!recipients.length) return;
  const opts: NotifyOptions = isCtx(optsOrCtx) ? { societyId: societyIdOf(optsOrCtx) } : optsOrCtx;
  if (!opts.societyId) {
    logger.error({ templateKey }, 'vendors notify skipped: no societyId');
    return;
  }
  t.afterCommit(async () => {
    try {
      await notify(templateKey, recipients, data, opts);
    } catch (err) {
      logger.error({ err, templateKey }, 'vendors notify failed');
    }
  });
}
/** 8.10 cache hook: module 24 `reportsCache.touch(societyId, 'vendors')` after commit of PO, bill and vendor writes; never throws. */
export function touchReports(t: Transaction, societyId: number): void {
  t.afterCommit(async () => {
    try {
      await vendorsPorts().reportsCache.touch(societyId, 'vendors');
    } catch (err) {
      logger.warn({ err, societyId }, 'vendors reportsCache.touch failed');
    }
  });
}
