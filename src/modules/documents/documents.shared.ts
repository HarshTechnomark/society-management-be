import { QueryTypes, Transaction, type Model, type ModelStatic, type WhereOptions } from 'sequelize';
import { sequelize } from '../../models';
import { now } from '../../lib/clock';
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
import { appUrl } from '../auth/auth.apps';
import { notify, type NotifyOptions, type Recipient } from '../communication/communication.public';
import { settings } from '../society-setup/society-setup.public';
import {
  DEFAULT_CERTIFICATE_CONFIG,
  ERR,
  SETTING,
  VERIFY_PATH,
  type CertificateType,
} from './documents.constants';
import { DEFAULT_TZ, todayIn } from '../vendors/vendors.time';
import type { CertificateTypeConfigView, DocumentsSettings } from './documents.types';

/** Module 23 helpers shared by the foundation and the parts: context, errors, transactions, locks, settings, audit, after-commit side effects. */

// ------------------------------------------------------------------ context
export function societyIdOf(ctx: Ctx): number {
  const id = ctx.society?.id;
  if (!id) throw new Error('documents: the context carries no society');
  return id;
}
export const tzOf = (ctx: Ctx): string => ctx.society?.timezone || DEFAULT_TZ;
/** Society-local today of the caller's society. */
export const todayOf = (ctx: Ctx): string => todayIn(now(), tzOf(ctx));
export const userIdOf = (ctx: Ctx): number | null => ctx.user?.id ?? null;
/** A context for jobs and hooks acting on one society (system actor; audit `actorRole 'system'`). */
export async function societyCtx(societyId: number, requestId = 'documents-job'): Promise<Ctx> {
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

// ------------------------------------------------------------------ verification links (BR-23-24)
/**
 * Resident app origin, read at call time (same rule as module 22's venue QR): `RESIDENT_APP_URL` when set, else the resident (`my.`)
 * origin of `APP_ORIGINS` (or the single sign-in address) through `auth.apps.appUrl`.
 */
export const residentAppUrl = (): string =>
  (process.env.RESIDENT_APP_URL || appUrl('RESIDENT', '')).replace(/\/+$/, '');
/** QR target of a certificate or share certificate: the public FE page `/verify/<code>` on the resident host. */
export const verifyUrl = (code: string): string => `${residentAppUrl()}${VERIFY_PATH}${code}`;
/** PDF footer line: "Verify at <host>/verify". */
export const verifyFooter = (): string => `Verify at ${new URL(residentAppUrl()).host}/verify`;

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
export const folderNotFound = nf(ERR.folderNotFound, 'Folder');
export const documentNotFound = nf(ERR.documentNotFound, 'Document');
export const certificateNotFound = nf(ERR.certificateNotFound, 'Certificate');
/** The file row exists but its bytes cannot be served (the development store keeps files in memory only). */
export const fileGone = (): AppError =>
  new AppError(
    404,
    ERR.fileNotFound,
    process.env.NODE_ENV === 'production'
      ? 'This file is no longer available.'
      : 'This file was kept in memory and is gone after a restart.',
  );
export const ruleNotFound = nf(ERR.ruleNotFound, 'Rule');
/** Generic `404 NOT_FOUND` (requests, register entries, share certificates, violations, compliance rows, jobs). */
export const notFound = (what: string) => nf(ERR.notFound, what);
export const legalHoldActive = (): AppError =>
  conflict(ERR.legalHoldActive, 'A legal hold is active on this item');
export const sourceManaged = (): AppError =>
  conflict(ERR.documentSourceManaged, 'This document is managed by another module');
export const documentPurged = (): AppError =>
  new AppError(410, ERR.documentPurged, 'This document was purged');
/** Optimistic version check (every PATCH and state action, README section 3). */
export function checkVersion(row: { version: number }, version: number): void {
  if (row.version !== version) throw stale();
}

// ------------------------------------------------------------------ transactions and locks
/**
 * Writes run in `docTx` (READ COMMITTED). Lock order (BR-23-75): unit row (module 08) → `societies` row (only to allocate a register serial or
 * share numbers) → this module's rows by ascending id.
 */
export const docTx = <T>(fn: (t: Transaction) => Promise<T>): Promise<T> =>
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
  const name = `doc_sp_${++savepointSeq}`;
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
/** Raw write with named replacements; returns affected rows (conditional updates, counters). Never logs. */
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
const str = (v: unknown, d: string) => (typeof v === 'string' && v ? v : d);
/** Section 2.2 settings with module 08 defaults applied; `certificatesConfig` is merged per type over the 7.14 defaults. */
export async function documentsSettings(societyId: number): Promise<DocumentsSettings> {
  const r = (await settings.getMany(societyId, Object.values(SETTING) as never)) as Record<string, unknown>;
  const g = (k: keyof typeof SETTING) => r[SETTING[k]];
  const bool = (k: keyof typeof SETTING, d: boolean) => (g(k) === undefined ? d : truthy(g(k)));
  const stored = (g('certificatesConfig') ?? {}) as Partial<
    Record<CertificateType, Partial<CertificateTypeConfigView>>
  >;
  const certificatesConfig = Object.fromEntries(
    Object.entries(DEFAULT_CERTIFICATE_CONFIG).map(([type, d]) => [
      type,
      { ...d, ...(stored[type as CertificateType] ?? {}) },
    ]),
  ) as Record<CertificateType, CertificateTypeConfigView>;
  return {
    expiryReminderDays: Array.isArray(g('expiryReminderDays'))
      ? (g('expiryReminderDays') as number[]).map(Number)
      : [60, 30, 7],
    quotaWarnPercent: int(g('quotaWarnPercent'), 80),
    certificatesConfig,
    feePayWithinDays: int(g('feePayWithinDays'), 7),
    sharesPerUnit: int(g('sharesPerUnit'), 5),
    shareFaceValuePaise: int(g('shareFaceValuePaise'), 5000),
    formLabelMembers: str(g('formLabelMembers'), 'Form I'),
    formLabelShares: str(g('formLabelShares'), 'Form J'),
    repeatWindowDays: int(g('repeatWindowDays'), 365),
    requireNoticeBeforeFine: bool('requireNoticeBeforeFine', true),
    noticeResponseDays: int(g('noticeResponseDays'), 7),
    appealDays: int(g('appealDays'), 15),
    fineDueDays: int(g('fineDueDays'), 15),
    escalateAtOffence: int(g('escalateAtOffence'), 3),
    escalateSecretaryDays: int(g('escalateSecretaryDays'), 3),
    escalateChairmanDays: int(g('escalateChairmanDays'), 7),
  };
}

// ------------------------------------------------------------------ audit (9.3)
/** Keys never copied into an audit row (9.3: nominee data, certificate `details`, descriptions, evidence; ids and lengths only). */
const AUDIT_FORBIDDEN =
  /^(nomineeName|nomineeMobile|nomineeAddress|guardianName|details|description|noticeMessage|responseText|appealText|evidenceFileIds|extractedText|body)$/;
/** One 9.3 audit row in `t` (system actor for jobs and hooks). Forbidden keys throw so a leak fails the part test. */
export async function auditDoc(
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
  const keys = [input.before, input.after].flatMap(o => (o && typeof o === 'object' ? Object.keys(o) : []));
  const bad = keys.find(k => AUDIT_FORBIDDEN.test(k));
  if (bad) throw new Error(`documents: an audit row must not hold "${bad}" (9.3)`);
  await audit(
    ctx,
    { ...input, entityId: input.entityId as never, societyId: societyIdOf(ctx) },
    t ?? undefined,
  );
}
/** Length of a text for audit rows (9.3 "ids and lengths only"). */
export const lengthOf = (v: string | null | undefined): number => (v ?? '').length;
/** A plain copy of a row for audit `before` / `after`: generated keys and personal / free-text columns dropped. */
const DROP = new Set([
  'parentKey',
  'activeKey',
  'activeOrdinaryKey',
  'liveKey',
  'pendingDuplicateKey',
  'openKey',
  'runningPackKey',
  'publishedKey',
  'draftKey',
  'extractedText',
  'nomineeName',
  'nomineeMobile',
  'nomineeAddress',
  'guardianName',
  'details',
  'description',
  'noticeMessage',
  'responseText',
  'appealText',
  'evidenceFileIds',
  'body',
  // 23.1 (added): the library search text holds the description
  'searchText',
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
/** Changed fields only (9.3 "before and after hold changed fields only"); `updatedAt` and `version` ignored. */
export function diff(
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
): { before: Record<string, unknown>; after: Record<string, unknown> } {
  const b: Record<string, unknown> = {};
  const a: Record<string, unknown> = {};
  for (const k of new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])) {
    if (k === 'updatedAt' || k === 'version') continue;
    if (JSON.stringify(before?.[k]) !== JSON.stringify(after?.[k])) {
      b[k] = before?.[k];
      a[k] = after?.[k];
    }
  }
  return { before: b, after: a };
}

// ------------------------------------------------------------------ after-commit side effects
/** Realtime after commit (9.4): payloads carry ids, states and counts only, never names or reporter data. */
export function emitAfterCommit(
  t: Transaction,
  room: string,
  event: string,
  payload: Record<string, unknown>,
): void {
  t.afterCommit(() => emitToRoom(room, event, payload));
}
const isCtx = (o: DocumentsNotifyOptions | Ctx): o is Ctx => 'requestId' in o;
/** Options of `notifyAfterCommit`: `societyId` is REQUIRED (module 16 refuses SOCIETY templates without it). */
export type DocumentsNotifyOptions = NotifyOptions & { societyId: number };
/**
 * `notify()` of module 16 after commit; a failure is logged and never fails the write. The 5th argument is the options (`{ societyId }`
 * required) or the request / system `ctx` (its society). Data never holds a violation reporter, other flats' dues, nominee data or certificate `details` (section 10).
 */
export function notifyAfterCommit(
  t: Transaction,
  templateKey: string,
  recipients: Recipient[],
  data: Record<string, unknown>,
  optsOrCtx: DocumentsNotifyOptions | Ctx,
): void {
  if (!recipients.length) return;
  const opts: NotifyOptions = isCtx(optsOrCtx) ? { societyId: societyIdOf(optsOrCtx) } : optsOrCtx;
  if (!opts.societyId) {
    logger.error({ templateKey }, 'documents notify skipped: no societyId');
    return;
  }
  t.afterCommit(async () => {
    try {
      await notify(templateKey, recipients, data, opts);
    } catch (err) {
      logger.error({ err, templateKey }, 'documents notify failed');
    }
  });
}
