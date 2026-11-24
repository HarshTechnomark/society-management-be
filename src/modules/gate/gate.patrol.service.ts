import { Op, UniqueConstraintError, type Transaction, type WhereOptions } from 'sequelize';
import { PatrolCheckpoint, PatrolRound, PatrolScan, SocietySetting, sequelize } from '../../models';
import { now } from '../../lib/clock';
import { audit } from '../../utils/audit';
import { ConflictError, NotFoundError, UnprocessableError, ValidationError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { settings } from '../society-setup/society-setup.public';
import {
  ADHOC_PLAN_KEY,
  AUDIT,
  ENTITY,
  ERR,
  FILE_PURPOSE,
  LIMITS,
  RT,
  SETTING,
  roomAdmin,
  roomGate,
  type IncidentCategory,
  type Observation,
  type RoundStatus,
} from './gate.constants';
import { newScanToken } from './gate.crypto';
import { createIncident } from './gate.incidents.core';
import { gatePorts } from './gate.ports';
import { assertPlanWindows, deviceTime, outOfOrder, roundAfterScan, scanValidity } from './gate.rules';
import {
  assertLocationNode,
  emitAfterCommit,
  lockRow,
  nodeNames,
  replayOf,
  societyIdOf,
  userIdOf,
  userNames,
} from './gate.shared';
import { ROUND_OPEN, roundMachine } from './gate.state';
import type { GateSite, PatrolPlan } from './gate.types';
import type { GateEventHandler } from './gate.events';
import { patrolSchemas, type ScanBody } from './gate.patrol.validation';

/**
 * Part 17.1: patrol (spec 8.6; BR-17-46 to 50, 6.6). Checkpoints are module 08 location nodes with a printed QR (`scanToken`) and an optional NFC tag;
 * plans live in the module 08 setting `visitors.patrolPlans` (written only here); rounds are created by the scheduler job or ad hoc; scans are append-only.
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
export const CHECKPOINT_QR_BASE = 'https://gate.societyapp.in/cp/';
const CLOSED: readonly RoundStatus[] = ['COMPLETED', 'PARTIAL', 'MISSED'];
const OBSERVATION_LABEL: Record<Observation, string> = {
  ALL_OK: 'All OK',
  LIGHT_NOT_WORKING: 'Light not working',
  DOOR_OPEN: 'Door open',
  WATER_LEAK: 'Water leak',
  SUSPICIOUS_PERSON: 'Suspicious person',
  FIRE_HAZARD: 'Fire hazard',
  OTHER: 'Observation',
};
const OBSERVATION_CATEGORY: Record<Observation, IncidentCategory> = {
  ALL_OK: 'OTHER',
  LIGHT_NOT_WORKING: 'SAFETY_HAZARD',
  DOOR_OPEN: 'SAFETY_HAZARD',
  WATER_LEAK: 'SAFETY_HAZARD',
  SUSPICIOUS_PERSON: 'SUSPICIOUS_ACTIVITY',
  FIRE_HAZARD: 'SAFETY_HAZARD',
  OTHER: 'OTHER',
};
const num = (v: string | number | null): number | null => (v === null ? null : Number(v));

// ------------------------------------------------------------------ checkpoints (8.6.2)
export async function checkpointDtos(societyId: number, rows: PatrolCheckpoint[], t?: Transaction) {
  const places = await nodeNames(
    societyId,
    rows.map(r => r.locationNodeId),
    t,
  );
  return rows.map(r => ({
    id: r.id,
    locationNodeId: r.locationNodeId,
    locationName: places.get(r.locationNodeId) ?? null,
    name: r.name,
    scanToken: r.scanToken,
    qrUrl: CHECKPOINT_QR_BASE + r.scanToken,
    nfcUid: r.nfcUid,
    latitude: num(r.latitude),
    longitude: num(r.longitude),
    radiusMeters: r.radiusMeters,
    instructions: r.instructions,
    sortOrder: r.sortOrder,
    status: r.status,
    archivedAt: r.archivedAt,
    tokenRotatedAt: r.tokenRotatedAt,
    version: r.version,
    createdAt: r.createdAt,
  }));
}
const oneCp = async (societyId: number, row: PatrolCheckpoint, t?: Transaction) =>
  (await checkpointDtos(societyId, [row], t))[0]!;

function mapCheckpointUnique(e: unknown): never {
  if (e instanceof UniqueConstraintError) {
    const msg = String((e.original as { sqlMessage?: string } | undefined)?.sqlMessage ?? e.message);
    if (msg.includes('uq_cp_nfc'))
      throw new ConflictError(ERR.nfcTagInUse, 'Another active checkpoint has this NFC tag');
    throw new ConflictError(ERR.checkpointNameTaken, 'Another active checkpoint has this name');
  }
  throw e;
}
async function assertCheckpointFree(
  societyId: number,
  f: { name?: string; nfcUid?: string | null },
  exceptId: number | null,
  t: Transaction,
): Promise<void> {
  const base = { societyId, status: 'ACTIVE', ...(exceptId ? { id: { [Op.ne]: exceptId } } : {}) };
  if (f.name && (await PatrolCheckpoint.count({ where: { ...base, name: f.name }, transaction: t })))
    throw new ConflictError(ERR.checkpointNameTaken, 'Another active checkpoint has this name');
  if (f.nfcUid && (await PatrolCheckpoint.count({ where: { ...base, nfcUid: f.nfcUid }, transaction: t })))
    throw new ConflictError(ERR.nfcTagInUse, 'Another active checkpoint has this NFC tag');
}

export interface CheckpointListQuery {
  status?: string;
  locationNodeId?: number;
  q?: string;
  sortBy: 'sortOrder' | 'name';
  sortOrder: 'asc' | 'desc';
  page: number;
  limit: number;
}
export async function listCheckpoints(ctx: Ctx, q: CheckpointListQuery) {
  const societyId = societyIdOf(ctx);
  const dir = q.sortOrder === 'desc' ? 'DESC' : 'ASC';
  const { rows, count } = await PatrolCheckpoint.findAndCountAll({
    where: {
      societyId,
      ...(q.status ? { status: q.status } : {}),
      ...(q.locationNodeId ? { locationNodeId: q.locationNodeId } : {}),
      ...(q.q ? { name: { [Op.like]: `%${q.q.replace(/[%_\\]/g, m => `\\${m}`)}%` } } : {}),
    },
    order: [
      [q.sortBy, dir],
      ['id', 'ASC'],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return { data: await checkpointDtos(societyId, rows), total: count };
}

export interface CheckpointInput {
  locationNodeId?: number;
  name?: string;
  nfcUid?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  radiusMeters?: number;
  instructions?: string | null;
  sortOrder?: number;
}
export async function createCheckpoint(
  ctx: Ctx,
  input: CheckpointInput & { locationNodeId: number; name: string },
) {
  const societyId = societyIdOf(ctx);
  return sequelize
    .transaction(async t => {
      await assertLocationNode(societyId, input.locationNodeId, t);
      await assertCheckpointFree(societyId, input, null, t);
      const row = await PatrolCheckpoint.create(
        {
          societyId,
          locationNodeId: input.locationNodeId,
          name: input.name,
          scanToken: newScanToken(),
          nfcUid: input.nfcUid ?? null,
          latitude: input.latitude == null ? null : String(input.latitude),
          longitude: input.longitude == null ? null : String(input.longitude),
          radiusMeters: input.radiusMeters ?? 50,
          instructions: input.instructions ?? null,
          sortOrder: input.sortOrder ?? 0,
          archivedAt: null,
          tokenRotatedAt: null,
          createdBy: userIdOf(ctx),
          updatedBy: userIdOf(ctx),
        },
        { transaction: t },
      );
      await audit(
        ctx,
        {
          action: AUDIT.checkpointCreated,
          entityType: ENTITY.patrolCheckpoint,
          entityId: row.id,
          entityLabel: row.name,
          after: { name: row.name, locationNodeId: row.locationNodeId, nfc: !!row.nfcUid },
          societyId,
        },
        t,
      );
      return oneCp(societyId, row, t);
    })
    .catch(mapCheckpointUnique);
}

async function lockActiveCheckpoint(societyId: number, id: number, version: number, t: Transaction) {
  const row = await lockRow(PatrolCheckpoint, societyId, id, t, ERR.checkpointNotFound, version);
  if (row.status !== 'ACTIVE') throw new ConflictError(ERR.invalidState, 'This checkpoint is archived');
  return row;
}

export async function updateCheckpoint(ctx: Ctx, id: number, input: CheckpointInput & { version: number }) {
  const societyId = societyIdOf(ctx);
  return sequelize
    .transaction(async t => {
      const row = await lockActiveCheckpoint(societyId, id, input.version, t);
      if (input.locationNodeId) await assertLocationNode(societyId, input.locationNodeId, t);
      await assertCheckpointFree(
        societyId,
        {
          name: input.name !== row.name ? input.name : undefined,
          nfcUid: input.nfcUid !== row.nfcUid ? input.nfcUid : undefined,
        },
        row.id,
        t,
      );
      const before = { name: row.name, locationNodeId: row.locationNodeId, nfcUid: row.nfcUid };
      if (input.locationNodeId !== undefined) row.locationNodeId = input.locationNodeId;
      if (input.name !== undefined) row.name = input.name;
      if (input.nfcUid !== undefined) row.nfcUid = input.nfcUid;
      if (input.latitude !== undefined)
        row.latitude = input.latitude === null ? null : String(input.latitude);
      if (input.longitude !== undefined)
        row.longitude = input.longitude === null ? null : String(input.longitude);
      if (input.radiusMeters !== undefined) row.radiusMeters = input.radiusMeters;
      if (input.instructions !== undefined) row.instructions = input.instructions;
      if (input.sortOrder !== undefined) row.sortOrder = input.sortOrder;
      row.version += 1;
      row.updatedBy = userIdOf(ctx);
      await row.save({ transaction: t });
      await audit(
        ctx,
        {
          action: AUDIT.checkpointUpdated,
          entityType: ENTITY.patrolCheckpoint,
          entityId: row.id,
          entityLabel: row.name,
          before,
          after: { name: row.name, locationNodeId: row.locationNodeId, nfcUid: row.nfcUid },
          societyId,
        },
        t,
      );
      return oneCp(societyId, row, t);
    })
    .catch(mapCheckpointUnique);
}

/** The keys of the stored plans (active ones) that use a checkpoint (BR-17-46). */
async function storedPlans(
  societyId: number,
  t?: Transaction,
): Promise<{ plans: PatrolPlan[]; version: number }> {
  const row = await SocietySetting.findOne({
    where: { societyId, settingKey: SETTING.patrolPlans },
    transaction: t,
  });
  return {
    plans: ((row?.valueJson as PatrolPlan[] | null) ?? []).map(p => ({ ...p })),
    version: row?.version ?? 0,
  };
}

export async function archiveCheckpoint(ctx: Ctx, id: number, input: { version: number }) {
  const societyId = societyIdOf(ctx);
  return sequelize.transaction(async t => {
    const row = await lockActiveCheckpoint(societyId, id, input.version, t);
    const using = (await storedPlans(societyId, t)).plans.filter(
      p => p.active !== false && p.checkpointIds.includes(row.id),
    );
    if (using.length)
      throw new ConflictError(
        ERR.checkpointInUse,
        `Remove this checkpoint from the plan ${using.map(p => p.name).join(', ')} first`,
      );
    row.status = 'ARCHIVED';
    row.archivedAt = now();
    row.version += 1;
    row.updatedBy = userIdOf(ctx);
    await row.save({ transaction: t });
    await audit(
      ctx,
      {
        action: AUDIT.checkpointArchived,
        entityType: ENTITY.patrolCheckpoint,
        entityId: row.id,
        entityLabel: row.name,
        before: { status: 'ACTIVE' },
        after: { status: 'ARCHIVED' },
        societyId,
      },
      t,
    );
    return oneCp(societyId, row, t);
  });
}

/** New `scanToken`: the printed QR stops working. */
export async function rotateCheckpointToken(ctx: Ctx, id: number, input: { version: number }) {
  const societyId = societyIdOf(ctx);
  return sequelize.transaction(async t => {
    const row = await lockActiveCheckpoint(societyId, id, input.version, t);
    row.scanToken = newScanToken();
    row.tokenRotatedAt = now();
    row.version += 1;
    row.updatedBy = userIdOf(ctx);
    await row.save({ transaction: t });
    await audit(
      ctx,
      {
        action: AUDIT.checkpointTokenRotated,
        entityType: ENTITY.patrolCheckpoint,
        entityId: row.id,
        entityLabel: row.name,
        after: { tokenRotatedAt: row.tokenRotatedAt },
        societyId,
      },
      t,
    );
    return oneCp(societyId, row, t);
  });
}

// ------------------------------------------------------------------ plans (8.6.3, BR-17-46)
export async function getPlans(ctx: Ctx) {
  return storedPlans(societyIdOf(ctx));
}

const planSig = (p: PatrolPlan): string =>
  JSON.stringify([p.name, p.startTimes, p.windowMinutes, p.checkpointIds, !!p.ordered, p.active !== false]);

/**
 * Saves with module 08 `settings.set` (version check). The route permission (`security.guards.edit`) is the gate for this module-owned setting, so the
 * module 08 namespace permission is granted for the call. Future SCHEDULED rounds of changed or removed plans starting more than 30 minutes ahead and
 * without scans are deleted; the next scheduler run recreates them.
 */
export async function savePlans(ctx: Ctx, input: { plans: PatrolPlan[]; version: number }) {
  const societyId = societyIdOf(ctx);
  assertPlanWindows(input.plans);
  return sequelize.transaction(async t => {
    const want = [...new Set(input.plans.flatMap(p => p.checkpointIds))];
    const active = want.length
      ? await PatrolCheckpoint.findAll({
          where: { societyId, id: { [Op.in]: want }, status: 'ACTIVE' },
          attributes: ['id'],
          transaction: t,
        })
      : [];
    const ok = new Set(active.map(c => c.id));
    const bad = want.filter(id => !ok.has(id));
    if (bad.length)
      throw new UnprocessableError(ERR.checkpointNotActive, 'Every checkpoint of a plan must be active', [
        { field: 'checkpointIds', message: `Not active: ${bad.join(', ')}` },
      ]);
    const before = await storedPlans(societyId, t);
    const sctx: Ctx = { ...ctx, permissions: new Set([...(ctx.permissions ?? []), 'settings.society.edit']) };
    const saved = await settings.set(sctx, societyId, SETTING.patrolPlans as never, input.plans as never, t, {
      version: input.version,
    });
    const now0 = now();
    const next = new Map(input.plans.map(p => [p.key, planSig(p)]));
    const changed = before.plans.filter(p => next.get(p.key) !== planSig(p)).map(p => p.key);
    let removedRounds = 0;
    if (changed.length)
      removedRounds = await PatrolRound.destroy({
        where: {
          societyId,
          planKey: { [Op.in]: changed },
          status: 'SCHEDULED',
          scannedCount: 0,
          scheduledStart: { [Op.gt]: new Date(now0.getTime() + 30 * MIN) },
        },
        transaction: t,
      });
    await audit(
      ctx,
      {
        action: AUDIT.patrolPlanUpdated,
        entityType: ENTITY.patrolPlan,
        entityId: societyId,
        before: { keys: before.plans.map(p => p.key), version: before.version },
        after: { keys: input.plans.map(p => p.key), version: saved.version, changed, removedRounds },
        societyId,
      },
      t,
    );
    return { plans: input.plans, version: saved.version };
  });
}

// ------------------------------------------------------------------ rounds (8.6.1, 8.6.4)
export async function roundDtos(societyId: number, rows: PatrolRound[], t?: Transaction) {
  const names = await userNames(
    rows.map(r => r.startedByUserId),
    t,
  );
  return rows.map(r => ({
    id: r.id,
    planKey: r.planKey,
    planName: r.planName,
    scheduledStart: r.scheduledStart,
    windowEnd: r.windowEnd,
    ordered: r.ordered,
    checkpointIds: r.checkpointIds,
    expectedCount: r.expectedCount,
    scannedCount: r.scannedCount,
    validScanCount: r.validScanCount,
    status: r.status,
    startedAt: r.startedAt,
    startedByUserId: r.startedByUserId,
    startedByName: r.startedByUserId ? (names.get(r.startedByUserId) ?? 'Guard') : null,
    completedAt: r.completedAt,
    closedAt: r.closedAt,
    missedCheckpointIds: r.missedCheckpointIds,
    version: r.version,
  }));
}

/** Rounds with their checkpoints `{ id, name, sortOrder, scanned, valid }` (gate list and ad-hoc start). */
async function withCheckpoints(societyId: number, rows: PatrolRound[], t?: Transaction) {
  const cpIds = [...new Set(rows.flatMap(r => r.checkpointIds))];
  const cps = cpIds.length
    ? await PatrolCheckpoint.findAll({ where: { societyId, id: { [Op.in]: cpIds } }, transaction: t })
    : [];
  const byId = new Map(cps.map(c => [c.id, c]));
  const scans = rows.length
    ? await PatrolScan.findAll({
        where: { roundId: { [Op.in]: rows.map(r => r.id) } },
        attributes: ['roundId', 'checkpointId', 'isValid'],
        transaction: t,
      })
    : [];
  const dtos = await roundDtos(societyId, rows, t);
  return dtos.map(d => ({
    ...d,
    checkpoints: d.checkpointIds.map(id => {
      const s = scans.find(x => x.roundId === d.id && x.checkpointId === id);
      const c = byId.get(id);
      return {
        id,
        name: c?.name ?? 'Checkpoint',
        sortOrder: c?.sortOrder ?? 0,
        instructions: c?.instructions ?? null,
        scanned: !!s,
        valid: !!s?.isValid,
      };
    }),
  }));
}

export interface RoundListQuery {
  from?: string;
  to?: string;
  status?: RoundStatus;
  planKey?: string;
  sortOrder: 'asc' | 'desc';
  page: number;
  limit: number;
}
/** 8.6.4: the page of rounds plus `compliance` over the closed rounds of the range (status filter not applied to it). */
export async function listRounds(ctx: Ctx, q: RoundListQuery) {
  const societyId = societyIdOf(ctx);
  const base: WhereOptions = {
    societyId,
    ...(q.planKey ? { planKey: q.planKey } : {}),
    ...(q.from || q.to
      ? {
          scheduledStart: {
            ...(q.from ? { [Op.gte]: new Date(q.from) } : {}),
            ...(q.to ? { [Op.lte]: new Date(q.to) } : {}),
          },
        }
      : {}),
  };
  const { rows, count } = await PatrolRound.findAndCountAll({
    where: { ...base, ...(q.status ? { status: q.status } : {}) },
    order: [
      ['scheduledStart', q.sortOrder === 'asc' ? 'ASC' : 'DESC'],
      ['id', 'DESC'],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  const closed = await PatrolRound.findAll({
    where: { ...base, status: { [Op.in]: CLOSED } },
    attributes: ['status', 'expectedCount', 'validScanCount'],
  });
  const expected = closed.reduce((s, r) => s + r.expectedCount, 0);
  const valid = closed.reduce((s, r) => s + r.validScanCount, 0);
  return {
    items: await roundDtos(societyId, rows),
    compliance: {
      rounds: closed.length,
      completed: closed.filter(r => r.status === 'COMPLETED').length,
      partial: closed.filter(r => r.status === 'PARTIAL').length,
      missed: closed.filter(r => r.status === 'MISSED').length,
      scanPct: expected > 0 ? Math.round((100 * valid) / expected) : null,
    },
    total: count,
  };
}

/** 8.6.4 detail: the round with its scans (guard name, time, distance, observation, photo URL, out of order). */
export async function roundDetail(ctx: Ctx, id: number) {
  const societyId = societyIdOf(ctx);
  const row = await PatrolRound.findOne({ where: { id, societyId } });
  if (!row) throw new NotFoundError(ERR.roundNotFound, 'Patrol round not found');
  const scans = await PatrolScan.findAll({
    where: { roundId: row.id },
    order: [
      ['scannedAt', 'ASC'],
      ['id', 'ASC'],
    ],
  });
  const [round] = await withCheckpoints(societyId, [row]);
  const names = await userNames(scans.map(s => s.guardUserId));
  const validSoFar: number[] = [];
  const out = [];
  for (const s of scans) {
    const ooo = row.ordered && s.isValid ? outOfOrder(row.checkpointIds, validSoFar, s.checkpointId) : false;
    if (s.isValid) validSoFar.push(s.checkpointId);
    const photo = s.photoFileId ? await gatePorts().files.downloadUrl(s.photoFileId, 10) : null;
    out.push({
      id: s.id,
      checkpointId: s.checkpointId,
      checkpointName: round!.checkpoints.find(c => c.id === s.checkpointId)?.name ?? 'Checkpoint',
      guardUserId: s.guardUserId,
      guardName: names.get(s.guardUserId) ?? 'Guard',
      method: s.method,
      scannedAt: s.scannedAt,
      receivedAt: s.receivedAt,
      distanceMeters: s.distanceMeters,
      accuracyMeters: s.accuracyMeters,
      isValid: s.isValid,
      invalidReason: s.invalidReason,
      observation: s.observation,
      note: s.note,
      photoUrl: photo?.url ?? null,
      incidentId: s.incidentId,
      outOfOrder: ooo,
    });
  }
  return { ...round!, scans: out };
}

/** 8.6.1 gate list: rounds with `scheduledStart` in the last or next 12 hours, each with its checkpoints. */
export async function gateRounds(ctx: Ctx) {
  const societyId = societyIdOf(ctx);
  const at = now();
  const rows = await PatrolRound.findAll({
    where: {
      societyId,
      scheduledStart: {
        [Op.between]: [new Date(at.getTime() - 12 * HOUR), new Date(at.getTime() + 12 * HOUR)],
      },
    },
    order: [
      ['scheduledStart', 'ASC'],
      ['id', 'ASC'],
    ],
  });
  return withCheckpoints(societyId, rows);
}

const emitRound = (t: Transaction, r: PatrolRound) => {
  const payload = {
    roundId: r.id,
    status: r.status,
    validScanCount: r.validScanCount,
    expectedCount: r.expectedCount,
  };
  emitAfterCommit(t, roomGate(r.societyId), RT.patrolUpdated, payload);
  emitAfterCommit(t, roomAdmin(r.societyId), RT.patrolUpdated, payload);
};

/** 8.6.1 ad hoc: IN_PROGRESS `adhoc` round over the given active checkpoints (default every active one by `sortOrder`), window 60 minutes. */
export async function startAdhocRound(ctx: Ctx, input: { clientEventId: string; checkpointIds?: number[] }) {
  const societyId = societyIdOf(ctx);
  const userId = userIdOf(ctx)!;
  return sequelize.transaction(async t => {
    const cps = await PatrolCheckpoint.findAll({
      where: {
        societyId,
        status: 'ACTIVE',
        ...(input.checkpointIds ? { id: { [Op.in]: input.checkpointIds } } : {}),
      },
      order: [
        ['sortOrder', 'ASC'],
        ['id', 'ASC'],
      ],
      transaction: t,
    });
    if (input.checkpointIds && cps.length !== input.checkpointIds.length)
      throw new UnprocessableError(ERR.checkpointNotActive, 'Every checkpoint must be active', [
        { field: 'checkpointIds', message: 'Unknown or archived checkpoint' },
      ]);
    if (!cps.length)
      throw new UnprocessableError(ERR.businessRuleFailed, 'Add a patrol checkpoint first', [
        { field: 'checkpointIds', message: 'No active checkpoint' },
      ]);
    const order = input.checkpointIds ?? cps.map(c => c.id);
    // `uq_round_plan_start` covers ad hoc rounds too: two rounds started in the same millisecond get distinct starts
    let at = now();
    while (
      await PatrolRound.count({
        where: { societyId, planKey: ADHOC_PLAN_KEY, scheduledStart: at },
        transaction: t,
      })
    )
      at = new Date(at.getTime() + 1);
    const row = await PatrolRound.create(
      {
        societyId,
        planKey: ADHOC_PLAN_KEY,
        planName: 'Ad-hoc round',
        scheduledStart: at,
        windowEnd: new Date(at.getTime() + LIMITS.adhocWindowMinutes * MIN),
        ordered: false,
        checkpointIds: order,
        expectedCount: order.length,
        status: 'IN_PROGRESS',
        startedAt: at,
        startedByUserId: userId,
        completedAt: null,
        closedAt: null,
        missedCheckpointIds: null,
        missedAlertSentAt: null,
        createdBy: userId,
        updatedBy: userId,
      },
      { transaction: t },
    );
    await audit(
      ctx,
      {
        action: AUDIT.roundStarted,
        entityType: ENTITY.patrolRound,
        entityId: row.id,
        entityLabel: row.planName,
        after: {
          status: row.status,
          adhoc: true,
          expectedCount: row.expectedCount,
          clientEventId: input.clientEventId,
        },
        societyId,
      },
      t,
    );
    emitRound(t, row);
    return (await withCheckpoints(societyId, [row], t))[0]!;
  });
}

/** 8.6.1 start: SCHEDULED and now within `[scheduledStart, windowEnd]` → IN_PROGRESS; otherwise `409 ROUND_CLOSED`. */
export async function startRound(ctx: Ctx, id: number, input: { clientEventId?: string }) {
  const societyId = societyIdOf(ctx);
  return sequelize.transaction(async t => {
    const row = await lockRow(PatrolRound, societyId, id, t, ERR.roundNotFound);
    const at = now();
    if (at.getTime() < row.scheduledStart.getTime() || at.getTime() > row.windowEnd.getTime())
      throw new ConflictError(ERR.roundClosed, 'This round is not open now');
    row.status = roundMachine.assert(row.status, 'START');
    row.startedAt = at;
    row.startedByUserId = userIdOf(ctx);
    row.version += 1;
    row.updatedBy = userIdOf(ctx);
    await row.save({ transaction: t });
    await audit(
      ctx,
      {
        action: AUDIT.roundStarted,
        entityType: ENTITY.patrolRound,
        entityId: row.id,
        entityLabel: row.planName,
        before: { status: 'SCHEDULED' },
        after: { status: row.status, clientEventId: input.clientEventId ?? null },
        societyId,
      },
      t,
    );
    emitRound(t, row);
    return (await withCheckpoints(societyId, [row], t))[0]!;
  });
}

// ------------------------------------------------------------------ scans (8.6.1, BR-17-48 to 50)
export interface ScanResult {
  scan: {
    id: number;
    checkpointId: number;
    isValid: boolean;
    invalidReason: string | null;
    distanceMeters: number | null;
    outOfOrder: boolean;
  };
  round: { id: number; status: RoundStatus; validScanCount: number; expectedCount: number };
  incidentId: number | null;
  duplicate: boolean;
}
const resultOf = (s: PatrolScan, r: PatrolRound, duplicate: boolean, ooo = false): ScanResult => ({
  scan: {
    id: s.id,
    checkpointId: s.checkpointId,
    isValid: s.isValid,
    invalidReason: s.invalidReason,
    distanceMeters: s.distanceMeters,
    outOfOrder: ooo,
  },
  round: { id: r.id, status: r.status, validScanCount: r.validScanCount, expectedCount: r.expectedCount },
  incidentId: s.incidentId,
  duplicate,
});

/**
 * Records one scan in the caller's transaction (online route and `gateEvents.apply` PATROL_SCAN). Replays of a `clientEventId` return the stored scan
 * (`CLIENT_EVENT_CONFLICT` when the payload differs); a second scan of a checkpoint returns the first one (`duplicate`). Invalid scans are stored and do
 * not count. A non-ALL_OK observation with `createIncident` creates the incident first (scans are append-only) and links it.
 */
export async function recordScan(
  ctx: Ctx,
  site: GateSite,
  input: ScanBody,
  t: Transaction,
): Promise<ScanResult> {
  const societyId = societyIdOf(ctx);
  const userId = userIdOf(ctx)!;
  const replay = await replayOf(
    PatrolScan,
    societyId,
    input.clientEventId,
    { roundId: input.roundId, method: input.method, observation: input.observation },
    t,
  );
  if (replay) {
    const r = await PatrolRound.findByPk(replay.roundId, { transaction: t });
    return resultOf(replay, r!, true);
  }
  const receivedAt = now();
  const dt = deviceTime(input.deviceRecordedAt ? new Date(input.deviceRecordedAt) : null, receivedAt);
  const round = await lockRow(PatrolRound, societyId, input.roundId, t, ERR.roundNotFound);
  if (!ROUND_OPEN.includes(round.status)) throw new ConflictError(ERR.roundClosed, 'This round is closed');
  const cp = await PatrolCheckpoint.findOne({
    where: {
      societyId,
      status: 'ACTIVE',
      ...(input.method === 'QR' ? { scanToken: input.token } : { nfcUid: input.token.toUpperCase() }),
    },
    transaction: t,
  });
  if (!cp)
    throw new UnprocessableError(
      ERR.checkpointTokenInvalid,
      'This is not an active checkpoint of the society',
      [{ field: 'token', message: 'Unknown checkpoint' }],
    );
  if (!round.checkpointIds.includes(cp.id))
    throw new UnprocessableError(ERR.checkpointNotInRound, 'This checkpoint is not part of the round', [
      { field: 'token', message: 'Not in this round' },
    ]);
  const earlier = await PatrolScan.findAll({ where: { roundId: round.id }, transaction: t });
  const first = earlier.find(s => s.checkpointId === cp.id);
  if (first) return resultOf(first, round, true);

  const online = !input.deviceRecordedAt || (!dt.offlineCaptured && !dt.clockSkew);
  const location =
    input.latitude !== undefined && input.longitude !== undefined
      ? { latitude: input.latitude, longitude: input.longitude, accuracyMeters: input.accuracyMeters ?? null }
      : null;
  const v = scanValidity({
    method: input.method,
    scannedAt: new Date(input.scannedAt),
    receivedAt,
    online,
    scheduledStart: round.scheduledStart,
    windowEnd: round.windowEnd,
    checkpoint: { latitude: num(cp.latitude), longitude: num(cp.longitude), radiusMeters: cp.radiusMeters },
    location,
    observation: input.observation,
  });
  const validScanned = earlier.filter(s => s.isValid).map(s => s.checkpointId);
  const ooo = round.ordered && v.isValid ? outOfOrder(round.checkpointIds, validScanned, cp.id) : false;

  let incidentId: number | null = null;
  if (input.createIncident && input.observation !== 'ALL_OK') {
    const label = OBSERVATION_LABEL[input.observation];
    const r = await createIncident(
      ctx,
      {
        title: `Patrol: ${label} at ${cp.name}`,
        category: OBSERVATION_CATEGORY[input.observation],
        severity: 'MEDIUM',
        description: input.note || `${label} reported at ${cp.name} during the round ${round.planName}.`,
        occurredAt: v.effectiveAt,
        locationNodeId: cp.locationNodeId,
        clientEventId: null,
      },
      { source: 'PATROL' },
      t,
    );
    incidentId = r.incident.id;
  }
  const scan = await PatrolScan.create(
    {
      societyId,
      roundId: round.id,
      checkpointId: cp.id,
      guardUserId: userId,
      guardDeviceId: site.deviceId,
      method: input.method,
      scannedAt: v.effectiveAt,
      receivedAt,
      latitude: location ? String(location.latitude) : null,
      longitude: location ? String(location.longitude) : null,
      accuracyMeters: input.accuracyMeters ?? null,
      distanceMeters: v.distanceMeters,
      isValid: v.isValid,
      invalidReason: v.invalidReason,
      observation: input.observation,
      note: input.note || null,
      photoFileId: input.photoFileId ?? null,
      incidentId,
      clientEventId: input.clientEventId,
    },
    { transaction: t },
  );
  if (input.photoFileId)
    await gatePorts().files.link(ctx, [input.photoFileId], 'patrol_scan', scan.id, FILE_PURPOSE.evidence, t);

  const wasScheduled = round.status === 'SCHEDULED';
  const next = roundAfterScan(round, v.isValid);
  round.status = roundMachine.assert(round.status, next.status === 'COMPLETED' ? 'COMPLETE' : 'SCAN');
  round.scannedCount = next.scannedCount;
  round.validScanCount = next.validScanCount;
  if (wasScheduled) {
    round.startedAt = receivedAt;
    round.startedByUserId = userId;
  }
  if (round.status === 'COMPLETED') round.completedAt = receivedAt;
  round.version += 1;
  round.updatedBy = userId;
  await round.save({ transaction: t });
  await audit(
    ctx,
    {
      action: AUDIT.scanRecorded,
      entityType: ENTITY.patrolScan,
      entityId: scan.id,
      entityLabel: cp.name,
      after: {
        roundId: round.id,
        checkpointId: cp.id,
        isValid: v.isValid,
        invalidReason: v.invalidReason,
        observation: input.observation,
        incidentId,
        roundStatus: round.status,
      },
      societyId,
    },
    t,
  );
  emitRound(t, round);
  return resultOf(scan, round, false, ooo);
}

export const scanOnline = (ctx: Ctx, site: GateSite, input: ScanBody) =>
  sequelize.transaction(t => recordScan(ctx, site, input, t));

/** 8.12.3 `PATROL_SCAN`: the payload is the online scan body (same Zod schema); the event carries `clientEventId` and `deviceRecordedAt`. */
export const patrolScanEvent: GateEventHandler = async (ctx, site, e, t) => {
  const parsed = patrolSchemas.scan.safeParse({
    ...e.payload,
    clientEventId: e.clientEventId,
    deviceRecordedAt: e.deviceRecordedAt,
  });
  if (!parsed.success)
    throw new ValidationError(
      parsed.error.issues.map(i => ({
        field: i.path.map(String).join('.') || 'payload',
        message: i.message,
      })),
    );
  const r = await recordScan(ctx, site, parsed.data, t);
  return { entityType: ENTITY.patrolScan, entityId: r.scan.id, duplicate: r.duplicate };
};
