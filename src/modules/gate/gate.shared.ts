import { Op, type Model, type ModelStatic, type Transaction } from 'sequelize';
import { AuditLog, LocationNode, Unit, User, sequelize } from '../../models';
import { logger } from '../../lib/logger';
import { emitToRoom } from '../../lib/realtime';
import { AppError, NotFoundError, UnprocessableError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { getSocietyInfo } from '../access-control/access-control.access';
import { notify, type NotifyOptions, type Recipient } from '../communication/communication.public';
import { settings } from '../society-setup/society-setup.public';
import { ERR, SETTING, type ApprovalMode, type VisitorType } from './gate.constants';
import { gatePorts } from './gate.ports';

/** Small helpers shared by the core and the parts (context, settings, units, nodes, locks, versions, after-commit side effects). */

export function societyIdOf(ctx: Ctx): number {
  const id = ctx.society?.id;
  if (!id) throw new Error('gate: the context carries no society');
  return id;
}
/** A context for jobs and hooks acting on one society (system actor, no user). */
export async function societyCtx(societyId: number, requestId = 'gate-job'): Promise<Ctx> {
  const s = await getSocietyInfo(societyId);
  return {
    requestId,
    ip: '',
    userAgent: '',
    society: s ?? { id: societyId, name: '', status: 'ACTIVE', timezone: 'Asia/Kolkata', planKey: '' },
    permissions: new Set(),
    unitIds: [],
    unitLinks: [],
    actorRoleKey: 'system',
  };
}
export const userIdOf = (ctx: Ctx): number | null => ctx.user?.id ?? null;
export const userNameOf = (ctx: Ctx): string => ctx.user?.name ?? 'System';

export const notImplemented = (what: string): AppError =>
  new AppError(501, ERR.notImplemented, `${what}: not implemented in foundation (filled by its part)`);
export const notFound = (code: string, what: string): AppError =>
  new NotFoundError(code, `${what} not found`);
export const stale = (): AppError =>
  new AppError(409, ERR.staleVersion, 'This record was changed by someone else. Reload and try again.');

/** Locks one row of the society `FOR UPDATE`; 404 with the entity code when missing or of another society; optional version check. */
export async function lockRow<M extends Model & { id: number; societyId: number; version?: number }>(
  model: ModelStatic<M>,
  societyId: number,
  id: number,
  t: Transaction,
  notFoundCode: string,
  version?: number,
): Promise<M> {
  const row = (await model.findOne({
    where: { id, societyId } as never,
    transaction: t,
    lock: t.LOCK.UPDATE,
  })) as M | null;
  if (!row) throw new NotFoundError(notFoundCode, 'Not found');
  if (version !== undefined && row.version !== version) throw stale();
  return row;
}

// ------------------------------------------------------------------ settings (7.15, module 08)
export interface GateSettings {
  approvalMode: ApprovalMode;
  approvalTimeoutSeconds: number;
  capturePhoto: boolean;
  deliveryDefault: 'ASK_RESIDENT' | 'LEAVE_AT_GATE' | 'SEND_UP';
  retentionDays: number;
  autoExitAfterHours: number;
  overstayMinutes: Record<VisitorType, number>;
  passGraceMinutes: number;
  passMaxDays: number;
  deliveryReminderHours: number;
  deliveryEscalateDays: number;
  sosEscalationSeconds: number;
  accessCardDepositPaise: number;
  accessCardReplacementFeePaise: number;
}
const KEYS = Object.entries(SETTING).filter(([k]) => k !== 'patrolPlans');
/** Every `visitors.*` setting except the patrol plans, read through module 08 (cached there). */
export async function gateSettings(societyId: number): Promise<GateSettings> {
  const raw = await settings.getMany(
    societyId,
    KEYS.map(([, v]) => v),
  );
  return Object.fromEntries(KEYS.map(([k, v]) => [k, raw[v]])) as unknown as GateSettings;
}

// ------------------------------------------------------------------ units and nodes (module 08)
export interface UnitInfo {
  id: number;
  label: string;
  buildingId: number;
  floor: number;
}
/** An ACTIVE unit of the society; 404 UNIT_NOT_FOUND otherwise (archived counts as missing). */
export async function activeUnit(societyId: number, unitId: number, t?: Transaction): Promise<UnitInfo> {
  const u = await Unit.findOne({ where: { id: unitId, societyId, status: 'ACTIVE' }, transaction: t });
  if (!u) throw new NotFoundError(ERR.unitNotFound, 'Unit not found');
  return { id: u.id!, label: u.label, buildingId: u.buildingId, floor: u.floor };
}
/** Labels of several units (any status), for DTOs. */
export async function unitLabels(
  societyId: number,
  ids: (number | null | undefined)[],
  t?: Transaction,
): Promise<Map<number, string>> {
  const want = [...new Set(ids.filter((x): x is number => !!x))];
  if (!want.length) return new Map();
  const rows = await Unit.findAll({
    where: { societyId, id: { [Op.in]: want } },
    attributes: ['id', 'label'],
    transaction: t,
  });
  return new Map(rows.map(r => [r.id!, r.label]));
}
/** Names of location nodes, for DTOs. */
export async function nodeNames(
  societyId: number,
  ids: (number | null | undefined)[],
  t?: Transaction,
): Promise<Map<number, string>> {
  const want = [...new Set(ids.filter((x): x is number => !!x))];
  if (!want.length) return new Map();
  const rows = await LocationNode.findAll({
    where: { societyId, id: { [Op.in]: want } },
    attributes: ['id', 'name'],
    transaction: t,
  });
  return new Map(rows.map(r => [r.id!, r.name]));
}
/** Names of users, for DTOs. */
export async function userNames(
  ids: (number | null | undefined)[],
  t?: Transaction,
): Promise<Map<number, string>> {
  const want = [...new Set(ids.filter((x): x is number => !!x))];
  if (!want.length) return new Map();
  const rows = await User.findAll({
    where: { id: { [Op.in]: want } },
    attributes: ['id', 'name'],
    transaction: t,
  });
  return new Map(rows.map(r => [r.id!, r.name ?? 'User']));
}
/** An ACTIVE AREA node with `areaType = 'GATE'` of the society (`422 GATE_INVALID`). */
export async function assertGateNode(
  societyId: number,
  nodeId: number,
  t?: Transaction,
): Promise<{ id: number; name: string }> {
  const n = await LocationNode.findOne({
    where: { id: nodeId, societyId, status: 'ACTIVE', nodeType: 'AREA', areaType: 'GATE' },
    transaction: t,
  });
  if (!n)
    throw new UnprocessableError(ERR.gateInvalid, 'Not an active gate of this society', [
      { field: 'gateNodeId', message: 'Pick an active gate' },
    ]);
  return { id: n.id!, name: n.name };
}
/** An ACTIVE location node of the society (`422 LOCATION_INVALID`). */
export async function assertLocationNode(
  societyId: number,
  nodeId: number,
  t?: Transaction,
  field = 'locationNodeId',
): Promise<{ id: number; name: string }> {
  const n = await LocationNode.findOne({
    where: { id: nodeId, societyId, status: 'ACTIVE' },
    transaction: t,
  });
  if (!n)
    throw new UnprocessableError(ERR.locationInvalid, 'Not an active place of this society', [
      { field, message: 'Pick an active place' },
    ]);
  return { id: n.id!, name: n.name };
}
/** The first active gate of the society (entries recorded by an admin or a roving device without a gate). */
export async function defaultGateNode(societyId: number, t?: Transaction): Promise<number | null> {
  const n = await LocationNode.findOne({
    where: { societyId, status: 'ACTIVE', nodeType: 'AREA', areaType: 'GATE' },
    order: [
      ['sortOrder', 'ASC'],
      ['id', 'ASC'],
    ],
    transaction: t,
  });
  return n?.id ?? null;
}

// ------------------------------------------------------------------ after-commit side effects (BR-17-62)
/** Realtime after commit (9.3). Payloads carry ids, labels and masked phones only. */
export function emitAfterCommit(
  t: Transaction,
  room: string,
  event: string,
  payload: Record<string, unknown>,
): void {
  t.afterCommit(() => emitToRoom(room, event, payload));
}
/** `notify()` of module 16 after commit; a failure is logged and never fails the write. */
export function notifyAfterCommit(
  t: Transaction,
  templateKey: string,
  recipients: Recipient[],
  data: Record<string, unknown>,
  opts: NotifyOptions = {},
): void {
  if (!recipients.length) return;
  t.afterCommit(async () => {
    try {
      await notify(templateKey, recipients, data, opts);
    } catch (err) {
      logger.error({ err, templateKey }, 'gate notify failed');
    }
  });
}
/** Module 24 `reportsCache.touch(societyId, 'gate')` after commit (8.15); never for a rollback. */
export function touchReports(t: Transaction, societyId: number): void {
  t.afterCommit(async () => {
    try {
      await gatePorts().reportsCache.touch(societyId, 'gate');
    } catch (err) {
      logger.warn({ err, societyId }, 'gate reportsCache.touch failed');
    }
  });
}
/** Runs a module 19 / 20 hook inside the transaction; errors are logged and never fail the gate action (8.15). */
export async function softHook(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    logger.warn({ err, hook: name }, 'gate hook failed (ignored)');
  }
}

// ------------------------------------------------------------------ offline client events (BR-17-57)
/**
 * Finds a row by `(societyId, clientEventId)`. When found, compares the fields of `expected` with the stored row: equal → the caller returns the stored
 * result with `duplicate: true`; different → `409 CLIENT_EVENT_CONFLICT`. Values are compared as strings (numbers, booleans and dates normalised).
 */
export async function replayOf<M extends Model>(
  model: ModelStatic<M>,
  societyId: number,
  clientEventId: string | null | undefined,
  expected: Record<string, unknown>,
  t?: Transaction,
): Promise<M | null> {
  if (!clientEventId) return null;
  const row = (await model.findOne({
    where: { societyId, clientEventId } as never,
    transaction: t,
  })) as M | null;
  if (!row) return null;
  const norm = (v: unknown): string =>
    v === null || v === undefined
      ? ''
      : v instanceof Date
        ? v.toISOString()
        : typeof v === 'boolean'
          ? v
            ? '1'
            : '0'
          : String(v);
  for (const [k, v] of Object.entries(expected)) {
    if (v === undefined) continue;
    if (norm((row as unknown as Record<string, unknown>)[k]) !== norm(v))
      throw new AppError(
        409,
        ERR.clientEventConflict,
        'This offline event was already applied with different data',
        [{ field: k, message: 'Differs from the first copy of this event' }],
      );
  }
  return row;
}

/**
 * BR-17-57 for offline ACTIONS: while `gateEvents.apply` runs a handler, the hash of the event's payload is kept per transaction, and the cores add it
 * to the action's audit row (`after.payloadHash`) next to `after.clientEventId`, so a later copy of the same `clientEventId` with other data is told
 * apart (409 CLIENT_EVENT_CONFLICT) from a plain replay. Online writes carry no hash.
 */
const eventHashes = new WeakMap<Transaction, { clientEventId: string; hash: string }>();
export async function withEventHash<T>(
  t: Transaction,
  clientEventId: string,
  hash: string,
  fn: () => Promise<T>,
): Promise<T> {
  eventHashes.set(t, { clientEventId, hash });
  try {
    return await fn();
  } finally {
    eventHashes.delete(t);
  }
}
/** The `clientEventId` (and, for an offline event, `payloadHash`) fields of an action's audit `after`. */
export function eventMeta(
  t: Transaction,
  clientEventId: string | null | undefined,
): { clientEventId: string | null; payloadHash?: string } {
  const m = eventHashes.get(t);
  return m && clientEventId && m.clientEventId === clientEventId
    ? { clientEventId, payloadHash: m.hash }
    : { clientEventId: clientEventId ?? null };
}

/** An earlier action found by `actionReplayOf`: its entity id and the audit `after` fields used to compare the payload. */
export interface PriorAction {
  entityId: number;
  payloadHash: string | null;
  decision: string | null;
}

/**
 * BR-17-57 for gate ACTIONS (decision, check-in, exit, cancel, collect, return, SOS ack / resolve, key return): the action has no row of its own, so
 * its `clientEventId` lives in the audit row (`after.clientEventId`) written in the same transaction. Returns the earlier action of this
 * `auditAction` with the same `clientEventId` recorded at or after `since` (BR-17-58: older events are rejected anyway, so the lookup stays a
 * range scan of `ix_audit_action (societyId, action, createdAt)`), or null. Without `t` it reads the latest committed rows.
 */
export async function actionReplayOf(
  societyId: number,
  auditAction: string,
  clientEventId: string | null | undefined,
  since: Date,
  t?: Transaction,
): Promise<PriorAction | null> {
  if (!clientEventId) return null;
  const row = await AuditLog.findOne({
    where: {
      societyId,
      action: auditAction,
      createdAt: { [Op.gte]: since },
      [Op.and]: [
        sequelize.where(
          sequelize.fn(
            'JSON_UNQUOTE',
            sequelize.fn('JSON_EXTRACT', sequelize.col('after'), sequelize.literal("'$.clientEventId'")),
          ),
          clientEventId,
        ),
      ],
    } as never,
    attributes: ['entityId', 'after'],
    order: [['createdAt', 'ASC']],
    transaction: t,
  });
  if (!row) return null;
  const r = row as unknown as { entityId: string | number; after: unknown };
  const after = (typeof r.after === 'string' ? JSON.parse(r.after) : (r.after ?? {})) as Record<
    string,
    unknown
  >;
  return {
    entityId: Number(r.entityId),
    payloadHash: typeof after.payloadHash === 'string' ? after.payloadHash : null,
    decision: typeof after.decision === 'string' ? after.decision : null,
  };
}

// ------------------------------------------------------------------ commit-then-fail (BR-17-16, BR-17-19, BR-17-35)
/** A failure that must be answered AFTER the transaction commits (the counter, time-out or hit it wrote must persist). */
export class Deferred {
  constructor(public readonly error: AppError) {}
}
export const deferFail = (error: AppError): Deferred => new Deferred(error);
export const isDeferred = (x: unknown): x is Deferred => x instanceof Deferred;
/** Runs `fn` in a transaction; when it returns `deferFail(error)`, commits and then throws the error. */
export async function gateTx<T>(fn: (t: Transaction) => Promise<T | Deferred>): Promise<T> {
  const r = await sequelize.transaction(fn);
  if (r instanceof Deferred) throw r.error;
  return r;
}
