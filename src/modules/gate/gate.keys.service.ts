import { Op, type Transaction } from 'sequelize';
import { AuditLog, KeyRegisterEntry, sequelize } from '../../models';
import { now } from '../../lib/clock';
import { audit } from '../../utils/audit';
import { ConflictError, NotFoundError, UnprocessableError } from '../../utils/errors';
import { pageMeta } from '../../utils/pagination';
import type { Ctx } from '../../types/context';
import { deposits } from '../accounts/accounts.public';
import { AUDIT, ENTITY, ERR, type KeyStatus, type KeyToType } from './gate.constants';
import { maskMobile } from './gate.crypto';
import { settleDeposit } from './gate.cards.deposits';
import { assertSocietyUser } from './gate.cards.service';
import type { GateEventHandler } from './gate.events';
import { assertDueBack, deviceTime } from './gate.rules';
import {
  eventMeta,
  activeUnit,
  assertLocationNode,
  lockRow,
  nodeNames,
  replayOf,
  societyIdOf,
  unitLabels,
  userNames,
} from './gate.shared';
import { keyMachine } from './gate.state';
import type { GateSite, OfflineMeta } from './gate.types';

/**
 * Part 17.4 key register (8.14.3; BR-17-56; 6.9). Issue and return work from the gate (paired device, `clientEventId`, offline events `KEY_ISSUE`
 * and `KEY_RETURN`) and from the office (`version` on actions). One OUT entry per tag (`409 KEY_ALREADY_OUT`); deposits through module 13.
 */
export async function keyDtos(rows: KeyRegisterEntry[], o: { unmasked?: boolean } = {}, t?: Transaction) {
  if (!rows.length) return [];
  const societyId = rows[0]!.societyId;
  const units = await unitLabels(
    societyId,
    rows.map(r => r.unitId),
    t,
  );
  const nodes = await nodeNames(
    societyId,
    rows.flatMap(r => [r.locationNodeId, r.issuedGateNodeId]),
    t,
  );
  const users = await userNames(
    rows.flatMap(r => [r.issuedByUserId, r.receivedByUserId]),
    t,
  );
  const at = now().getTime();
  return rows.map(k => ({
    id: k.id,
    keyLabel: k.keyLabel,
    keyTag: k.keyTag,
    locationNodeId: k.locationNodeId,
    locationName: k.locationNodeId ? (nodes.get(k.locationNodeId) ?? null) : null,
    issuedToType: k.issuedToType,
    issuedToName: k.issuedToName,
    issuedToMobile: o.unmasked ? k.issuedToMobile : maskMobile(k.issuedToMobile),
    issuedToUserId: k.issuedToUserId,
    unitId: k.unitId,
    unitLabel: k.unitId ? (units.get(k.unitId) ?? null) : null,
    purpose: k.purpose,
    issuedAt: k.issuedAt,
    issuedByName: users.get(k.issuedByUserId) ?? null,
    issuedGateName: k.issuedGateNodeId ? (nodes.get(k.issuedGateNodeId) ?? null) : null,
    dueBackAt: k.dueBackAt,
    status: k.status,
    overdue: k.status === 'OUT' && k.dueBackAt.getTime() < at,
    returnedAt: k.returnedAt,
    receivedByName: k.receivedByUserId ? (users.get(k.receivedByUserId) ?? null) : null,
    returnNote: k.returnNote,
    lostAt: k.lostAt,
    lostNote: k.lostNote,
    depositPaise: Number(k.depositPaise),
    depositId: k.depositId,
    depositStatus: k.depositStatus,
    depositRefundedPaise: Number(k.depositRefundedPaise),
    version: k.version,
    createdAt: k.createdAt,
  }));
}
const one = async (k: KeyRegisterEntry, t?: Transaction, unmasked = false) =>
  (await keyDtos([k], { unmasked }, t))[0]!;

const alreadyOut = () => new ConflictError(ERR.keyAlreadyOut, 'This key is already out');

export interface KeyIssueInput extends OfflineMeta {
  keyLabel: string;
  keyTag: string;
  locationNodeId?: number | null;
  issuedToType: KeyToType;
  issuedToName: string;
  issuedToMobile?: string | null;
  issuedToUserId?: number | null;
  unitId?: number | null;
  purpose: string;
  dueBackAt: string;
  depositPaise?: number;
}

/** 8.14.3 issue (gate or office). Replays of a `clientEventId` return the stored entry (`duplicate: true`). */
export async function issueKey(ctx: Ctx, site: GateSite, input: KeyIssueInput, t: Transaction) {
  const societyId = societyIdOf(ctx);
  const replay = await replayOf(
    KeyRegisterEntry,
    societyId,
    input.clientEventId,
    { keyTag: input.keyTag, issuedToName: input.issuedToName },
    t,
  );
  if (replay) return { entry: replay, duplicate: true };
  const dtm = deviceTime(input.deviceRecordedAt ? new Date(input.deviceRecordedAt) : null, now());
  const dueBackAt = new Date(input.dueBackAt);
  assertDueBack(dueBackAt, dtm.at);
  const depositPaise = input.depositPaise ?? 0;
  if (depositPaise > 0 && !input.unitId)
    throw new UnprocessableError(ERR.depositUnitRequired, 'A deposit needs a flat', [
      { field: 'unitId', message: 'Required with a deposit' },
    ]);
  if (input.unitId) await activeUnit(societyId, input.unitId, t);
  if (input.locationNodeId) await assertLocationNode(societyId, input.locationNodeId, t);
  if (input.issuedToUserId) await assertSocietyUser(societyId, input.issuedToUserId, 'issuedToUserId', t);
  const open = await KeyRegisterEntry.findOne({
    where: { societyId, keyTag: input.keyTag, status: 'OUT' },
    attributes: ['id'],
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (open) throw alreadyOut();
  let k: KeyRegisterEntry;
  try {
    k = await KeyRegisterEntry.create(
      {
        societyId,
        keyLabel: input.keyLabel,
        keyTag: input.keyTag,
        locationNodeId: input.locationNodeId ?? null,
        issuedToType: input.issuedToType,
        issuedToName: input.issuedToName,
        issuedToMobile: input.issuedToMobile ?? null,
        issuedToUserId: input.issuedToUserId ?? null,
        unitId: input.unitId ?? null,
        purpose: input.purpose,
        issuedAt: dtm.at,
        issuedByUserId: ctx.user!.id,
        issuedGateNodeId: site.gateNodeId,
        dueBackAt,
        returnedAt: null,
        receivedByUserId: null,
        returnNote: null,
        lostAt: null,
        lostNote: null,
        overdueAlertedAt: null,
        depositPaise,
        depositId: null,
        clientEventId: input.clientEventId ?? null,
        deviceRecordedAt: input.deviceRecordedAt ? new Date(input.deviceRecordedAt) : null,
        createdBy: ctx.user!.id,
        updatedBy: ctx.user!.id,
      },
      { transaction: t },
    );
  } catch (err) {
    if ((err as Error).name === 'SequelizeUniqueConstraintError') throw alreadyOut();
    throw err;
  }
  if (depositPaise > 0) {
    const d = await deposits.request(
      ctx,
      {
        unitId: input.unitId!,
        kind: 'KEY',
        refType: ENTITY.keyEntry,
        refId: k.id,
        amountPaise: depositPaise,
        title: `Key ${k.keyTag} deposit`,
      },
      t,
    );
    k.depositId = d.depositId;
    k.depositStatus = 'AWAITING';
    await k.save({ transaction: t });
  }
  await audit(
    ctx,
    {
      action: AUDIT.keyIssued,
      entityType: ENTITY.keyEntry,
      entityId: k.id,
      entityLabel: k.keyTag,
      after: {
        keyTag: k.keyTag,
        keyLabel: k.keyLabel,
        issuedToType: k.issuedToType,
        unitId: k.unitId,
        dueBackAt: k.dueBackAt,
        depositPaise,
        depositId: k.depositId,
        deviceId: site.deviceId,
        clientEventId: k.clientEventId,
      },
      societyId,
    },
    t,
  );
  return { entry: k, duplicate: false };
}

/**
 * 8.14.3 return (gate: `version` optional, `clientEventId` stored in the audit row; office: `version` required). BR-17-55 refund with an optional
 * deduction. A gate replay of the same `clientEventId` on a RETURNED entry is a duplicate, not an error.
 */
export async function returnKey(
  ctx: Ctx,
  site: GateSite,
  id: number,
  input: OfflineMeta & { note?: string; deductionPaise?: number; version?: number },
  t: Transaction,
): Promise<{ entry: KeyRegisterEntry; duplicate: boolean }> {
  const societyId = societyIdOf(ctx);
  const k = await lockRow(KeyRegisterEntry, societyId, id, t, ERR.keyNotFound, input.version);
  if (k.status === 'RETURNED' && input.clientEventId) {
    const same = await AuditLog.count({
      where: {
        societyId,
        entityType: ENTITY.keyEntry,
        entityId: String(k.id),
        action: AUDIT.keyReturned,
        [Op.and]: [
          sequelize.where(
            sequelize.fn(
              'JSON_UNQUOTE',
              sequelize.fn('JSON_EXTRACT', sequelize.col('after'), sequelize.literal("'$.clientEventId'")),
            ),
            input.clientEventId,
          ),
        ],
      } as never,
      transaction: t,
    });
    if (same) return { entry: k, duplicate: true };
  }
  const to = keyMachine.assert(k.status, 'RETURN');
  const dtm = deviceTime(input.deviceRecordedAt ? new Date(input.deviceRecordedAt) : null, now());
  const fromDeposit = k.depositStatus;
  const deduction = input.deductionPaise ?? 0;
  k.depositStatus = await settleDeposit(
    ctx,
    k,
    'RETURN',
    deduction,
    input.note || `Key ${k.keyTag} returned`,
    t,
  );
  k.status = to;
  k.returnedAt = dtm.at < k.issuedAt ? k.issuedAt : dtm.at;
  k.receivedByUserId = ctx.user?.id ?? null;
  k.returnNote = input.note || null;
  k.version += 1;
  k.updatedBy = ctx.user?.id ?? null;
  await k.save({ transaction: t });
  await audit(
    ctx,
    {
      action: AUDIT.keyReturned,
      entityType: ENTITY.keyEntry,
      entityId: k.id,
      entityLabel: k.keyTag,
      before: { status: 'OUT', depositStatus: fromDeposit },
      after: {
        status: k.status,
        depositStatus: k.depositStatus,
        deductionPaise: deduction,
        deviceId: site.deviceId,
        ...eventMeta(t, input.clientEventId),
      },
      reason: input.note || null,
      societyId,
    },
    t,
  );
  return { entry: k, duplicate: false };
}

/** 8.14.3 lost (office): the deposit is forfeited. */
export async function reportKeyLost(ctx: Ctx, id: number, b: { note: string; version: number }) {
  const societyId = societyIdOf(ctx);
  return sequelize.transaction(async t => {
    const k = await lockRow(KeyRegisterEntry, societyId, id, t, ERR.keyNotFound, b.version);
    const to = keyMachine.assert(k.status, 'LOSE');
    const fromDeposit = k.depositStatus;
    k.depositStatus = await settleDeposit(ctx, k, 'LOSE', 0, b.note, t);
    k.status = to;
    k.lostAt = now();
    k.lostNote = b.note;
    k.version += 1;
    k.updatedBy = ctx.user?.id ?? null;
    await k.save({ transaction: t });
    await audit(
      ctx,
      {
        action: AUDIT.keyLost,
        entityType: ENTITY.keyEntry,
        entityId: k.id,
        entityLabel: k.keyTag,
        before: { status: 'OUT', depositStatus: fromDeposit },
        after: { status: k.status, depositStatus: k.depositStatus },
        reason: b.note,
        societyId,
      },
      t,
    );
    return one(k, t);
  });
}

// ------------------------------------------------------------------ route wrappers
export async function issueKeyTx(ctx: Ctx, site: GateSite, input: KeyIssueInput) {
  return sequelize.transaction(async t => {
    const r = await issueKey(ctx, site, input, t);
    return { ...(await one(r.entry, t)), duplicate: r.duplicate };
  });
}
export async function returnKeyTx(
  ctx: Ctx,
  site: GateSite,
  id: number,
  input: OfflineMeta & { note?: string; deductionPaise?: number; version?: number },
) {
  return sequelize.transaction(async t => {
    const r = await returnKey(ctx, site, id, input, t);
    return { ...(await one(r.entry, t)), duplicate: r.duplicate };
  });
}

// ------------------------------------------------------------------ reads
export interface KeyListQuery {
  status: KeyStatus | 'ALL';
  overdueOnly?: boolean;
  keyTag?: string;
  q?: string;
  from?: string;
  to?: string;
  page: number;
  limit: number;
  sortBy: 'issuedAt' | 'dueBackAt';
  sortOrder: 'asc' | 'desc';
}
const DAY = 86_400_000;
const istStart = (ymd: string) => new Date(`${ymd}T00:00:00.000+05:30`);

export async function listKeys(societyId: number, q: KeyListQuery, o: { unmasked?: boolean } = {}) {
  const where: Record<string | symbol, unknown> = { societyId };
  if (q.status !== 'ALL') where.status = q.status;
  if (q.overdueOnly) {
    where.status = 'OUT';
    where.dueBackAt = { [Op.lt]: now() };
  }
  if (q.keyTag) where.keyTag = q.keyTag;
  if (q.from || q.to)
    where.issuedAt = {
      ...(q.from ? { [Op.gte]: istStart(q.from) } : {}),
      ...(q.to ? { [Op.lt]: new Date(istStart(q.to).getTime() + DAY) } : {}),
    };
  if (q.q) {
    const like = `%${q.q.replace(/[\\%_]/g, m => `\\${m}`)}%`;
    where[Op.or] = [
      { keyLabel: { [Op.like]: like } },
      { issuedToName: { [Op.like]: like } },
      { keyTag: { [Op.like]: like.toUpperCase() } },
    ];
  }
  const dir = q.sortOrder.toUpperCase();
  const { rows, count } = await KeyRegisterEntry.findAndCountAll({
    where,
    order: [
      [q.sortBy, dir],
      ['id', dir],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return { data: await keyDtos(rows, o), pagination: pageMeta(q.page, q.limit, count) };
}
export async function keyDetail(societyId: number, id: number) {
  const k = await KeyRegisterEntry.findOne({ where: { id, societyId } });
  if (!k) throw new NotFoundError(ERR.keyNotFound, 'Key entry not found');
  return one(k);
}

// ------------------------------------------------------------------ offline events (8.12.3)
const payload = <T>(e: Parameters<GateEventHandler>[2]) =>
  ({ ...e.payload, clientEventId: e.clientEventId, deviceRecordedAt: e.deviceRecordedAt }) as unknown as T;

export const keyIssueHandler: GateEventHandler = async (ctx, site, e, t) => {
  const p = payload<KeyIssueInput>(e);
  if (typeof p.keyTag === 'string') p.keyTag = p.keyTag.trim().toUpperCase();
  const r = await issueKey(ctx, site, p, t);
  return { entityType: ENTITY.keyEntry, entityId: r.entry.id, duplicate: r.duplicate };
};
export const keyReturnHandler: GateEventHandler = async (ctx, site, e, t) => {
  let id = e.targetId;
  if (!id && e.targetClientEventId) {
    const row = await KeyRegisterEntry.findOne({
      where: { societyId: societyIdOf(ctx), clientEventId: e.targetClientEventId },
      attributes: ['id'],
      transaction: t,
    });
    id = row?.id;
  }
  if (!id) throw new NotFoundError(ERR.keyNotFound, 'Key entry not found');
  const r = await returnKey(ctx, site, id, payload(e), t);
  return { entityType: ENTITY.keyEntry, entityId: r.entry.id, duplicate: r.duplicate };
};
