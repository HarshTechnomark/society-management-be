import { Op, UniqueConstraintError, type Transaction, type WhereOptions } from 'sequelize';
import { Vehicle, sequelize } from '../../models';
import { now } from '../../lib/clock';
import { audit } from '../../utils/audit';
import { AppError, NotFoundError, UnprocessableError, ValidationError } from '../../utils/errors';
import { pageMeta, type PageMeta } from '../../utils/pagination';
import type { Ctx } from '../../types/context';
import { assertUnitAccess } from '../access-control/access-control.public';
import { residents } from '../residents/residents.public';
import { entitlements } from '../subscriptions/subscriptions.public';
import {
  AUDIT,
  ENT,
  ENTITY,
  ERR,
  FILE_PURPOSE,
  LIMITS,
  NOTIFY,
  PERM,
  REGISTERED_STATUSES,
  type DocType,
} from './parking.constants';
import { vehicleDtos } from './parking.dto';
import { lifecycle } from './parking.lifecycle';
import { parkingPorts } from './parking.ports';
import {
  checkVehicleLimit,
  docDateOk,
  initialVehicleStatus,
  needsReverification,
  normaliseRegNo,
  displayPlate,
  stripPlate,
  vehicleLimitOf,
  vehicleWarnings,
  yearYYOf,
} from './parking.rules';
import {
  assertEligibleUnit,
  auditParking,
  checkVersion,
  lockUnit,
  lockVehicle,
  notifyAfterCommit,
  parkingSettings,
  parkingTx,
  reasonRequired,
  registeredVehicleCount,
  snapshot,
  societyIdOf,
  todayOf,
  touchReports,
  unitChangedAfterCommit,
  unitLabels,
  userIdOf,
  vehicleNotFound,
  vehiclesChangedAfterCommit,
} from './parking.shared';
import { vehicleMachine } from './parking.state';
import { addDaysYmd } from './parking.time';
import type { VehicleDto, VehicleWriteDto } from './parking.types';
import type {
  VehicleCreateInput,
  VehicleExportQuery,
  VehicleListQuery,
  VehiclePatchInput,
} from './parking.vehicles.validation';

/**
 * Part 19.2 vehicles (8.11, 8.12 documents and export, 8.19 resident writes). Admin and resident writes share one code path; `byAdmin` decides
 * BR-19-24 (over-limit reason), BR-19-25 (flat label in the 409) and BR-19-27 (initial status, re-verification). Every write locks the unit
 * (`units.lockActive`) before counting or checking uniqueness, audits in the transaction and emits `parking.vehicles.changed` after commit.
 */

type Who = { byAdmin: boolean };
const source = (w: Who) => (w.byAdmin ? 'admin' : 'resident');

// ------------------------------------------------------------------ errors
function alreadyRegistered(unitLabel: string | null): AppError {
  return new AppError(
    409,
    ERR.vehicleAlreadyRegistered,
    'This vehicle is already registered in this society',
    unitLabel
      ? [{ field: 'regNo', message: `Registered to ${unitLabel}`, unitLabel }]
      : [{ field: 'regNo', message: 'Already registered in this society' }],
  );
}
const ownerNotLinked = () =>
  new UnprocessableError(ERR.ownerNotLinked, 'The owner must be a resident of this flat', [
    { field: 'ownerResidentId', message: 'Choose a resident linked to the flat' },
  ]);
const documentNotFound = () => new NotFoundError(ERR.documentNotFound, 'Document not found');

// ------------------------------------------------------------------ helpers
/** BR-19-28: `insuranceValidTo` / `pucValidTo` between today − 5 years and today + 10 years (else 400). */
function assertDocDates(
  i: { insuranceValidTo?: string | null; pucValidTo?: string | null },
  today: string,
): void {
  const bad = (['insuranceValidTo', 'pucValidTo'] as const).filter(k => i[k] && !docDateOk(i[k]!, today));
  if (bad.length)
    throw new ValidationError(
      bad.map(field => ({ field, message: 'Date must be within 5 years back and 10 years ahead' })),
    );
}

/** BR-19-26: an explicit owner must have an active link to the flat; omitted → the caller's own resident record of that flat (else none). */
async function resolveOwner(
  ctx: Ctx,
  societyId: number,
  unitId: number,
  ownerResidentId: number | null | undefined,
): Promise<number | null> {
  if (ownerResidentId === null) return null;
  const links = await residents.listForUnit(societyId, unitId);
  if (ownerResidentId !== undefined) {
    if (!links.some(l => l.residentId === ownerResidentId)) throw ownerNotLinked();
    return ownerResidentId;
  }
  return links.find(l => l.userId && l.userId === ctx.user?.id)?.residentId ?? null;
}

/** BR-19-25 under the unit lock (the unique key `uq_v_active_reg` also catches a race across flats). */
async function assertRegFree(
  societyId: number,
  regNo: string,
  w: Who,
  t: Transaction,
  exceptId?: number,
): Promise<void> {
  const other = await Vehicle.findOne({
    where: {
      societyId,
      regNo,
      status: { [Op.in]: [...REGISTERED_STATUSES] },
      ...(exceptId ? { id: { [Op.ne]: exceptId } } : {}),
    },
    transaction: t,
  });
  if (!other) return;
  const label = w.byAdmin
    ? ((await unitLabels(societyId, [other.unitId], t)).get(other.unitId) ?? null)
    : null;
  throw alreadyRegistered(label);
}

/** BR-19-24 (feature `parking.vehicle_limits`): `{ isOverLimit }` or `422 VEHICLE_LIMIT_EXCEEDED`; call after `lockUnit`. */
async function limitCheck(
  societyId: number,
  unitId: number,
  vehicleClass: Vehicle['vehicleClass'],
  w: Who,
  overLimitReason: string | undefined,
  t: Transaction,
  exceptId?: number,
): Promise<{ isOverLimit: boolean }> {
  if (!(await entitlements.isFeatureOn(societyId, ENT.vehicleLimits as never))) return { isOverLimit: false };
  const s = await parkingSettings(societyId);
  let current = await registeredVehicleCount(societyId, unitId, vehicleClass, t);
  if (exceptId) {
    const self = await Vehicle.findOne({ where: { id: exceptId, societyId }, transaction: t });
    if (self && self.vehicleClass === vehicleClass && REGISTERED_STATUSES.includes(self.status)) current -= 1;
  }
  return checkVehicleLimit({
    current,
    limit: vehicleLimitOf(s, vehicleClass),
    isAdmin: w.byAdmin,
    overLimitReason,
  });
}

const uniqueGuard = async <T>(fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof UniqueConstraintError) throw alreadyRegistered(null);
    throw err;
  }
};

const notifyData = (v: Vehicle, unitLabel: string, reason?: string | null) => ({
  vehicleId: v.id,
  regNoDisplay: v.regNoDisplay,
  unitLabel,
  ...(reason ? { reason } : {}),
});
const labelOf = async (societyId: number, unitId: number, t?: Transaction) =>
  (await unitLabels(societyId, [unitId], t)).get(unitId) ?? '';

/** Common after-commit effects of a vehicle write (9.3 realtime to the gate and the flat, 9.4 reports touch). */
function afterWrite(t: Transaction, societyId: number, unitId: number): void {
  vehiclesChangedAfterCommit(t, societyId);
  unitChangedAfterCommit(t, unitId);
  touchReports(t, societyId);
}
async function linkFiles(ctx: Ctx, v: Vehicle, ids: (number | null | undefined)[], t: Transaction) {
  const want = [...new Set(ids.filter((x): x is number => !!x))];
  if (want.length)
    await parkingPorts().files.link(ctx, want, 'vehicle', v.id, FILE_PURPOSE.vehicleDocument, t);
}
export async function vehicleDto(societyId: number, v: Vehicle, t?: Transaction): Promise<VehicleDto> {
  return (await vehicleDtos(societyId, [v], t))[0]!;
}
async function writeDto(ctx: Ctx, v: Vehicle): Promise<VehicleWriteDto> {
  const sid = societyIdOf(ctx);
  const fresh = (await Vehicle.findByPk(v.id))!;
  return {
    ...(await vehicleDto(sid, fresh)),
    warnings: vehicleWarnings(
      {
        insuranceValidTo: fresh.insuranceValidTo,
        pucValidTo: fresh.pucValidTo,
        isOverLimit: Boolean(fresh.isOverLimit),
      },
      todayOf(ctx),
    ),
  };
}

// ------------------------------------------------------------------ create (8.11 POST, 8.19 POST)
export async function createVehicle(ctx: Ctx, input: VehicleCreateInput, w: Who): Promise<VehicleWriteDto> {
  const sid = societyIdOf(ctx);
  const today = todayOf(ctx);
  if (!w.byAdmin) assertUnitAccess(ctx, input.unitId, ERR.unitNotFound);
  const s = await parkingSettings(sid);
  const plate = normaliseRegNo(input.regNo, { yearYY: yearYYOf(today), allowOther: s.allowOtherPlateFormat });
  assertDocDates(input, today);
  const v = await uniqueGuard(() =>
    parkingTx(async t => {
      const unit = await lockUnit(sid, input.unitId, t);
      assertEligibleUnit(unit);
      const ownerResidentId = await resolveOwner(ctx, sid, unit.id, input.ownerResidentId);
      await assertRegFree(sid, plate.regNo, w, t);
      const { isOverLimit } = await limitCheck(sid, unit.id, input.vehicleClass, w, input.overLimitReason, t);
      const status = initialVehicleStatus({
        byAdmin: w.byAdmin,
        requireVerification: s.requireVehicleVerification,
        plateFormat: plate.plateFormat,
      });
      const row = await Vehicle.create(
        {
          societyId: sid,
          unitId: unit.id,
          ownerResidentId,
          registeredByUserId: userIdOf(ctx),
          regNo: plate.regNo,
          regNoDisplay: displayPlate(input.regNo),
          plateFormat: plate.plateFormat,
          vehicleClass: input.vehicleClass,
          fuelType: input.fuelType ?? 'PETROL',
          make: input.make ?? null,
          model: input.model ?? null,
          colour: input.colour ?? null,
          status,
          isOverLimit,
          overLimitReason: isOverLimit ? input.overLimitReason!.trim() : null,
          rcFileId: input.rcFileId ?? null,
          insuranceFileId: input.insuranceFileId ?? null,
          pucFileId: input.pucFileId ?? null,
          insuranceValidTo: input.insuranceValidTo ?? null,
          pucValidTo: input.pucValidTo ?? null,
          verifiedBy: status === 'ACTIVE' && w.byAdmin ? userIdOf(ctx) : null,
          verifiedAt: status === 'ACTIVE' && w.byAdmin ? now() : null,
          createdBy: userIdOf(ctx),
          updatedBy: userIdOf(ctx),
        },
        { transaction: t },
      );
      await linkFiles(ctx, row, [row.rcFileId, row.insuranceFileId, row.pucFileId], t);
      await auditParking(ctx, t, {
        action: AUDIT.vehicleRegistered,
        entityType: ENTITY.vehicle,
        entityId: row.id,
        entityLabel: row.regNo,
        after: { ...snapshot(row), source: source(w) },
      });
      if (status === 'PENDING_VERIFICATION')
        notifyAfterCommit(
          t,
          NOTIFY.vehiclePending,
          [{ permission: PERM.vehiclesEdit }],
          notifyData(row, unit.label),
          {
            societyId: sid,
          },
        );
      afterWrite(t, sid, unit.id);
      return row;
    }),
  );
  return writeDto(ctx, v);
}

// ------------------------------------------------------------------ edit (8.11 PATCH, 8.19 PATCH)
async function loadVehicle(ctx: Ctx, id: number, w: Who): Promise<Vehicle> {
  const v = await Vehicle.findOne({ where: { id, societyId: societyIdOf(ctx) } });
  if (!v || (!w.byAdmin && !(ctx.unitIds ?? []).includes(v.unitId))) throw vehicleNotFound();
  return v;
}

export async function patchVehicle(
  ctx: Ctx,
  id: number,
  input: Omit<VehiclePatchInput, 'overLimitReason'> & { overLimitReason?: string },
  w: Who,
): Promise<VehicleWriteDto> {
  const sid = societyIdOf(ctx);
  const today = todayOf(ctx);
  const pre = await loadVehicle(ctx, id, w);
  const s = await parkingSettings(sid);
  const plate =
    input.regNo !== undefined
      ? normaliseRegNo(input.regNo, { yearYY: yearYYOf(today), allowOther: s.allowOtherPlateFormat })
      : null;
  assertDocDates(input, today);
  const v = await uniqueGuard(() =>
    parkingTx(async t => {
      const unit = await lockUnit(sid, pre.unitId, t);
      const row = await lockVehicle(sid, id, t, input.version);
      vehicleMachine.assert(row.status, 'EDIT');
      const before = snapshot(row);
      const patch: Partial<Vehicle> = {};
      const changed = {
        regNo: !!plate && plate.regNo !== row.regNo,
        vehicleClass: input.vehicleClass !== undefined && input.vehicleClass !== row.vehicleClass,
        rcFileId: input.rcFileId !== undefined && input.rcFileId !== row.rcFileId,
      };
      if (plate) {
        if (changed.regNo) await assertRegFree(sid, plate.regNo, w, t, row.id);
        Object.assign(patch, {
          regNo: plate.regNo,
          regNoDisplay: displayPlate(input.regNo!),
          plateFormat: plate.plateFormat,
        });
      }
      if (changed.vehicleClass) {
        const { isOverLimit } = await limitCheck(
          sid,
          row.unitId,
          input.vehicleClass!,
          w,
          input.overLimitReason,
          t,
          row.id,
        );
        Object.assign(patch, {
          vehicleClass: input.vehicleClass,
          isOverLimit,
          overLimitReason: isOverLimit ? input.overLimitReason!.trim() : null,
        });
      }
      if (input.ownerResidentId !== undefined && input.ownerResidentId !== row.ownerResidentId)
        patch.ownerResidentId = await resolveOwner(ctx, sid, row.unitId, input.ownerResidentId);
      for (const k of ['fuelType', 'make', 'model', 'colour'] as const)
        if (input[k] !== undefined) (patch as Record<string, unknown>)[k] = input[k];
      const newFiles: number[] = [];
      for (const k of ['rcFileId', 'insuranceFileId', 'pucFileId'] as const)
        if (input[k] !== undefined && input[k] !== row[k]) {
          (patch as Record<string, unknown>)[k] = input[k];
          if (input[k]) newFiles.push(input[k]!);
        }
      // BR-19-29: a changed date resets its reminder stage
      if (input.insuranceValidTo !== undefined && input.insuranceValidTo !== row.insuranceValidTo)
        Object.assign(patch, { insuranceValidTo: input.insuranceValidTo, insuranceReminderStage: 0 });
      if (input.pucValidTo !== undefined && input.pucValidTo !== row.pucValidTo)
        Object.assign(patch, { pucValidTo: input.pucValidTo, pucReminderStage: 0 });
      // BR-19-27: a resident edit of regNo, class or RC of an ACTIVE vehicle goes back to verification; a new OTHER plate always does
      const reverify =
        needsReverification({
          byResident: !w.byAdmin,
          status: row.status,
          requireVerification: s.requireVehicleVerification,
          changed,
        }) ||
        (!w.byAdmin && changed.regNo && plate?.plateFormat === 'OTHER' && row.status === 'ACTIVE');
      if (reverify) {
        patch.status = vehicleMachine.assert(row.status, 'REVERIFY');
        Object.assign(patch, { verifiedBy: null, verifiedAt: null });
      }
      await row.update({ ...patch, version: row.version + 1, updatedBy: userIdOf(ctx) }, { transaction: t });
      await linkFiles(ctx, row, newFiles, t);
      await auditParking(ctx, t, {
        action: AUDIT.vehicleUpdated,
        entityType: ENTITY.vehicle,
        entityId: row.id,
        entityLabel: row.regNo,
        before,
        after: { ...snapshot(row), source: source(w) },
      });
      if (reverify)
        notifyAfterCommit(
          t,
          NOTIFY.vehiclePending,
          [{ permission: PERM.vehiclesEdit }],
          notifyData(row, unit.label),
          {
            societyId: sid,
          },
        );
      afterWrite(t, sid, row.unitId);
      return row;
    }),
  );
  return writeDto(ctx, v);
}

// ------------------------------------------------------------------ verify, block, unblock, deactivate (8.11)
export async function verifyVehicle(
  ctx: Ctx,
  id: number,
  input: { version: number; decision: 'APPROVE' | 'REJECT'; reason?: string },
): Promise<VehicleWriteDto> {
  const sid = societyIdOf(ctx);
  const v = await parkingTx(async t => {
    const row = await lockVehicle(sid, id, t, input.version);
    const status = vehicleMachine.assert(row.status, input.decision);
    const reason = input.reason?.trim() ?? '';
    if (input.decision === 'REJECT' && reason.length < LIMITS.reasonMin) throw reasonRequired();
    const before = snapshot(row);
    await row.update(
      {
        status,
        verifiedBy: userIdOf(ctx),
        verifiedAt: now(),
        rejectReason: input.decision === 'REJECT' ? reason : null,
        version: row.version + 1,
        updatedBy: userIdOf(ctx),
      },
      { transaction: t },
    );
    await auditParking(ctx, t, {
      action: input.decision === 'APPROVE' ? AUDIT.vehicleVerified : AUDIT.vehicleRejected,
      entityType: ENTITY.vehicle,
      entityId: row.id,
      entityLabel: row.regNo,
      before,
      after: snapshot(row),
      reason: input.decision === 'REJECT' ? reason : null,
    });
    if (row.registeredByUserId)
      notifyAfterCommit(
        t,
        input.decision === 'APPROVE' ? NOTIFY.vehicleVerified : NOTIFY.vehicleRejected,
        [row.registeredByUserId],
        notifyData(row, await labelOf(sid, row.unitId, t), input.decision === 'REJECT' ? reason : null),
        { societyId: sid },
      );
    afterWrite(t, sid, row.unitId);
    return row;
  });
  return writeDto(ctx, v);
}

export async function blockVehicle(
  ctx: Ctx,
  id: number,
  input: { version: number; reason?: string },
): Promise<VehicleWriteDto> {
  const sid = societyIdOf(ctx);
  const v = await parkingTx(async t => {
    const row = await lockVehicle(sid, id, t, input.version);
    const status = vehicleMachine.assert(row.status, 'BLOCK');
    const reason = input.reason?.trim() ?? '';
    if (reason.length < LIMITS.reasonMin) throw reasonRequired();
    const before = snapshot(row);
    await row.update(
      { status, blockedReason: reason, version: row.version + 1, updatedBy: userIdOf(ctx) },
      { transaction: t },
    );
    await auditParking(ctx, t, {
      action: AUDIT.vehicleBlocked,
      entityType: ENTITY.vehicle,
      entityId: row.id,
      entityLabel: row.regNo,
      before,
      after: snapshot(row),
      reason,
    });
    notifyAfterCommit(
      t,
      NOTIFY.vehicleBlocked,
      [{ unitId: row.unitId, relation: 'ANY' }],
      notifyData(row, await labelOf(sid, row.unitId, t), reason),
      { societyId: sid },
    );
    afterWrite(t, sid, row.unitId);
    return row;
  });
  return writeDto(ctx, v);
}

export async function unblockVehicle(
  ctx: Ctx,
  id: number,
  input: { version: number },
): Promise<VehicleWriteDto> {
  const sid = societyIdOf(ctx);
  const v = await parkingTx(async t => {
    const row = await lockVehicle(sid, id, t, input.version);
    const status = vehicleMachine.assert(row.status, 'UNBLOCK');
    const before = snapshot(row);
    await row.update(
      { status, blockedReason: null, version: row.version + 1, updatedBy: userIdOf(ctx) },
      { transaction: t },
    );
    await auditParking(ctx, t, {
      action: AUDIT.vehicleUnblocked,
      entityType: ENTITY.vehicle,
      entityId: row.id,
      entityLabel: row.regNo,
      before,
      after: snapshot(row),
    });
    afterWrite(t, sid, row.unitId);
    return row;
  });
  return writeDto(ctx, v);
}

/** 8.11 admin deactivate (`ADMIN` / `SOLD`); stickers revoked by `lifecycle.deactivateVehicle`. */
export async function deactivateVehicle(
  ctx: Ctx,
  id: number,
  input: { version: number; reason: 'ADMIN' | 'SOLD'; note?: string },
): Promise<VehicleWriteDto> {
  const sid = societyIdOf(ctx);
  const v = await parkingTx(async t => {
    const row = await lockVehicle(sid, id, t, input.version);
    await lifecycle.deactivateVehicle(ctx, row, input.reason, t, {
      note: input.note ?? null,
      source: 'admin',
    });
    unitChangedAfterCommit(t, row.unitId);
    return row;
  });
  return writeDto(ctx, v);
}

/** 8.19 `DELETE /me/vehicles/:id?version=`: INACTIVE `REMOVED_BY_RESIDENT`, stickers revoked; admins told to collect issued stickers. */
export async function removeMyVehicle(ctx: Ctx, id: number, version: number): Promise<VehicleWriteDto> {
  const sid = societyIdOf(ctx);
  await loadVehicle(ctx, id, { byAdmin: false });
  const v = await parkingTx(async t => {
    const row = await lockVehicle(sid, id, t);
    checkVersion(row, version);
    const { revokedStickerNos } = await lifecycle.deactivateVehicle(ctx, row, 'REMOVED_BY_RESIDENT', t, {
      source: 'resident',
    });
    if (revokedStickerNos.length)
      notifyAfterCommit(
        t,
        NOTIFY.vehicleRemoved,
        [{ permission: PERM.vehiclesEdit }],
        { ...notifyData(row, await labelOf(sid, row.unitId, t)), stickerNos: revokedStickerNos.join(', ') },
        { societyId: sid },
      );
    unitChangedAfterCommit(t, row.unitId);
    return row;
  });
  return writeDto(ctx, v);
}

// ------------------------------------------------------------------ reads (8.11)
const LIKE = (s: string) => `%${s.replace(/[\\%_]/g, m => `\\${m}`)}%`;

function listWhere(
  societyId: number,
  q: Omit<VehicleExportQuery, 'sortBy' | 'sortOrder'>,
  today: string,
): WhereOptions {
  const where: Record<string | symbol, unknown> = {
    societyId,
    status: { [Op.in]: q.status ?? [...REGISTERED_STATUSES] },
  };
  if (q.unitId) where.unitId = q.unitId;
  if (q.vehicleClass) where.vehicleClass = q.vehicleClass;
  if (q.fuelType) where.fuelType = q.fuelType;
  if (q.plateFormat) where.plateFormat = q.plateFormat;
  if (q.isOverLimit !== undefined) where.isOverLimit = q.isOverLimit;
  if (q.insuranceExpiring)
    where.insuranceValidTo = { [Op.ne]: null, [Op.lte]: addDaysYmd(today, q.insuranceExpiring) };
  if (q.q) {
    const or: WhereOptions[] = [{ make: { [Op.like]: LIKE(q.q) } }, { model: { [Op.like]: LIKE(q.q) } }];
    const frag = stripPlate(q.q);
    if (/^[A-Z0-9]{2,12}$/.test(frag)) or.push({ regNo: { [Op.like]: LIKE(frag) } });
    where[Op.or] = or;
  }
  return where as WhereOptions;
}
function listOrder(q: Pick<VehicleListQuery, 'sortBy' | 'sortOrder'>) {
  const dir = q.sortOrder.toUpperCase() as 'ASC' | 'DESC';
  const key =
    q.sortBy === 'unitLabel'
      ? sequelize.literal('(SELECT u.label FROM units u WHERE u.id = `Vehicle`.`unitId`)')
      : q.sortBy;
  return [[key, dir] as [unknown, string], ['id', dir] as [string, string]];
}

export async function listVehicles(
  ctx: Ctx,
  q: VehicleListQuery,
): Promise<{ data: VehicleDto[]; pagination: PageMeta }> {
  const sid = societyIdOf(ctx);
  const where = listWhere(sid, q, todayOf(ctx));
  const { rows, count } = await Vehicle.findAndCountAll({
    where,
    order: listOrder(q) as never,
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return { data: await vehicleDtos(sid, rows), pagination: pageMeta(q.page, q.limit, count) };
}

export async function vehicleDetail(ctx: Ctx, id: number): Promise<VehicleDto> {
  const v = await loadVehicle(ctx, id, { byAdmin: true });
  return vehicleDto(societyIdOf(ctx), v);
}

// ------------------------------------------------------------------ documents (8.12)
const DOC_COLUMN: Record<DocType, 'rcFileId' | 'insuranceFileId' | 'pucFileId'> = {
  RC: 'rcFileId',
  INSURANCE: 'insuranceFileId',
  PUC: 'pucFileId',
};
/** `{ url, expiresAt }` of an RC, insurance or PUC file; residents only for their flats (`404 VEHICLE_NOT_FOUND`). Audited. */
export async function documentUrl(
  ctx: Ctx,
  id: number,
  docType: DocType,
  w: Who,
): Promise<{ url: string; expiresAt: string }> {
  const sid = societyIdOf(ctx);
  const v = await loadVehicle(ctx, id, w);
  const fileId = v[DOC_COLUMN[docType]];
  if (!fileId) throw documentNotFound();
  const link = await parkingPorts().files.downloadUrl(fileId, LIMITS.photoUrlMinutes);
  if (!link) throw documentNotFound();
  await audit(ctx, {
    action: AUDIT.vehicleDocumentDownloaded,
    entityType: ENTITY.vehicle,
    entityId: v.id as never,
    entityLabel: v.regNo,
    after: { docType, fileId, source: source(w) },
    societyId: sid,
  });
  return { url: link.url, expiresAt: link.expiresAt.toISOString() };
}

// ------------------------------------------------------------------ export (8.12)
export function csvCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  let s = v instanceof Date ? v.toISOString() : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // CSV injection guard
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
const CSV_COLUMNS = [
  'Reg no',
  'As written',
  'Flat',
  'Owner',
  'Class',
  'Fuel',
  'Make',
  'Model',
  'Colour',
  'Status',
  'Over limit',
  'Insurance valid to',
  'PUC valid to',
  'Stickers',
  'Registered at',
];
/** CSV of the filtered list (no files, no phones); audit `parking.vehicle.exported` with the filters and the row count. */
export async function exportVehicles(
  ctx: Ctx,
  q: VehicleExportQuery,
): Promise<{ csv: string; rows: number; filename: string }> {
  const sid = societyIdOf(ctx);
  const rows = await Vehicle.findAll({
    where: listWhere(sid, q, todayOf(ctx)),
    order: listOrder(q) as never,
    limit: LIMITS.cacheFullMax,
  });
  const dtos = await vehicleDtos(sid, rows);
  const byId = new Map(rows.map(r => [r.id, r]));
  const lines = [CSV_COLUMNS.join(',')];
  for (const d of dtos)
    lines.push(
      [
        d.regNo,
        d.regNoDisplay,
        d.unit.label,
        d.owner?.name ?? '',
        d.vehicleClass,
        d.fuelType,
        d.make,
        d.model,
        d.colour,
        d.status,
        d.isOverLimit ? 'yes' : 'no',
        d.insuranceValidTo,
        d.pucValidTo,
        d.stickers.map(s => s.stickerNo).join(' '),
        byId.get(d.id)!.createdAt,
      ]
        .map(csvCell)
        .join(','),
    );
  await audit(ctx, {
    action: AUDIT.vehicleExported,
    entityType: ENTITY.vehicle,
    entityId: 'export' as never,
    after: { filters: q, rowCount: rows.length },
    societyId: sid,
  });
  const day = now().toISOString().slice(0, 10);
  return { csv: `${lines.join('\r\n')}\r\n`, rows: rows.length, filename: `vehicles-${day}.csv` };
}
