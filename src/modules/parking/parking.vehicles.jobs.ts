import { Op, QueryTypes } from 'sequelize';
import { ParkingViolation, Resident, Vehicle, VehicleSticker, sequelize } from '../../models';
import { now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import { registerProcessor, registerRepeatable } from '../../lib/queue';
import type { Ctx } from '../../types/context';
import {
  AUDIT,
  ENTITY,
  JOBS,
  JOB_SCHEDULE,
  LIMITS,
  NOTIFY,
  PARKING_QUEUE,
  REGISTERED_STATUSES,
  type DeactivationReason,
  type ParkingJob,
} from './parking.constants';
import { jobMayRun } from './parking.jobs';
import { lifecycle } from './parking.lifecycle';
import { parkingPorts } from './parking.ports';
import { renewalReminderDue, reminderStageDue } from './parking.rules';
import {
  auditParking,
  notifyAfterCommit,
  parkingSettings,
  parkingTx,
  societyCtx,
  todayOf,
  touchReports,
  unitChangedAfterCommit,
  unitLabels,
  vehiclesChangedAfterCommit,
} from './parking.shared';
import { addDaysYmd, daysBetween } from './parking.time';

/**
 * Part 19.2 jobs of queue `parking` (9.1): `document-reminders` (09:00, BR-19-29), `sticker-renewals` (09:15, BR-19-38), `reconcile-residents`
 * (00:45, BR-19-30, every plan) and `retention` (03:30, BR-19-65, every plan). Each walks the societies that have candidate rows, skips the ones
 * `jobMayRun` stops, and changes each row in its own transaction after re-reading it under lock (idempotent: stages, `renewalReminderFor`,
 * status guards, `anonymisedAt` / `photosPurgedAt` NULL checks). Each returns the number of rows it changed.
 */

const RUN_SOCIETIES_MAX = 10_000;
async function societiesWith(sql: string, replacements: Record<string, unknown> = {}): Promise<number[]> {
  const rows = await sequelize.query<{ societyId: number }>(`${sql} LIMIT ${RUN_SOCIETIES_MAX}`, {
    replacements,
    type: QueryTypes.SELECT,
  });
  return rows.map(r => Number(r.societyId));
}
async function perSociety(
  job: ParkingJob,
  ids: number[],
  fn: (ctx: Ctx, societyId: number) => Promise<number>,
): Promise<number> {
  let done = 0;
  for (const societyId of ids) {
    try {
      if (!(await jobMayRun(societyId, job))) continue;
      done += await fn(await societyCtx(societyId, `parking:${job}`), societyId);
    } catch (err) {
      logger.error({ err, societyId, job }, `parking:${job} failed for a society`);
    }
  }
  return done;
}

// ------------------------------------------------------------------ document-reminders (BR-19-29)
const DOCS = [
  { document: 'INSURANCE', date: 'insuranceValidTo', stage: 'insuranceReminderStage' },
  { document: 'PUC', date: 'pucValidTo', stage: 'pucReminderStage' },
] as const;

/** Recipient of a document reminder: the owner resident's login, else the flat's residents. */
async function ownerRecipient(v: Vehicle) {
  if (v.ownerResidentId) {
    const r = await Resident.findOne({
      where: { id: v.ownerResidentId },
      attributes: ['userId'],
      paranoid: false,
    });
    if (r?.userId) return [r.userId];
  }
  return [{ unitId: v.unitId, relation: 'ANY' as const }];
}

export async function runDocumentReminders(): Promise<number> {
  const ids = await societiesWith(
    `SELECT DISTINCT societyId FROM vehicles WHERE status = 'ACTIVE' AND (insuranceValidTo IS NOT NULL OR pucValidTo IS NOT NULL)`,
  );
  return perSociety(JOBS.documentReminders, ids, async (ctx, societyId) => {
    const today = todayOf(ctx);
    const horizon = addDaysYmd(today, LIMITS.reminderDays[0]!);
    const candidates = await Vehicle.findAll({
      where: {
        societyId,
        status: 'ACTIVE',
        [Op.or]: [
          { insuranceValidTo: { [Op.between]: [today, horizon] } },
          { pucValidTo: { [Op.between]: [today, horizon] } },
        ],
      },
      attributes: ['id'],
      order: [['id', 'ASC']],
    });
    let n = 0;
    for (const c of candidates) {
      for (const d of DOCS) {
        const sent = await parkingTx(async t => {
          const v = await Vehicle.findOne({
            where: { id: c.id, societyId },
            transaction: t,
            lock: t.LOCK.UPDATE,
          });
          if (!v || v.status !== 'ACTIVE') return false;
          const validTo = v[d.date];
          const due = reminderStageDue(validTo, today, v[d.stage]);
          if (!due) return false;
          await v.update({ [d.stage]: due }, { transaction: t, silent: true });
          const label = (await unitLabels(societyId, [v.unitId], t)).get(v.unitId) ?? '';
          notifyAfterCommit(
            t,
            due === 3 ? NOTIFY.documentExpired : NOTIFY.documentExpiring,
            await ownerRecipient(v),
            {
              vehicleId: v.id,
              regNoDisplay: v.regNoDisplay,
              unitLabel: label,
              document: d.document,
              validTo,
              ...(due === 3 ? {} : { daysLeft: daysBetween(today, validTo!) }),
            },
            { societyId },
          );
          return true;
        });
        if (sent) n++;
      }
    }
    return n;
  });
}

// ------------------------------------------------------------------ sticker-renewals (BR-19-38)
export async function runStickerRenewals(): Promise<number> {
  const ids = await societiesWith(
    `SELECT DISTINCT societyId FROM vehicle_stickers WHERE status = 'ISSUED' AND validTo IS NOT NULL
       AND (renewalReminderFor IS NULL OR renewalReminderFor <> validTo)`,
  );
  return perSociety(JOBS.stickerRenewals, ids, async (ctx, societyId) => {
    const today = todayOf(ctx);
    const candidates = await VehicleSticker.findAll({
      where: {
        societyId,
        status: 'ISSUED',
        validTo: { [Op.between]: [today, addDaysYmd(today, LIMITS.stickerRenewalReminderDays)] },
      },
      attributes: ['id'],
      order: [['id', 'ASC']],
    });
    let n = 0;
    for (const c of candidates) {
      const sent = await parkingTx(async t => {
        const st = await VehicleSticker.findOne({
          where: { id: c.id, societyId },
          transaction: t,
          lock: t.LOCK.UPDATE,
        });
        if (!st || st.status !== 'ISSUED' || !renewalReminderDue(st.validTo, today, st.renewalReminderFor))
          return false;
        await st.update({ renewalReminderFor: st.validTo }, { transaction: t, silent: true });
        const v = await Vehicle.findOne({
          where: { id: st.vehicleId, societyId },
          attributes: ['regNoDisplay'],
          transaction: t,
        });
        notifyAfterCommit(
          t,
          NOTIFY.stickerRenewalDue,
          [{ unitId: st.unitId, relation: 'ANY' }],
          {
            stickerId: st.id,
            stickerNo: st.stickerNo,
            regNoDisplay: v?.regNoDisplay ?? '',
            validTo: st.validTo,
          },
          { societyId },
        );
        return true;
      });
      if (sent) n++;
    }
    return n;
  });
}

// ------------------------------------------------------------------ reconcile-residents (BR-19-30)
export async function runReconcileResidents(): Promise<number> {
  const ids = await societiesWith(`SELECT DISTINCT societyId FROM vehicles WHERE status IN (:statuses)`, {
    statuses: [...REGISTERED_STATUSES],
  });
  return perSociety(JOBS.reconcileResidents, ids, async (ctx, societyId) => {
    const today = todayOf(ctx);
    const rows = await sequelize.query<{ id: number; reason: DeactivationReason }>(
      `SELECT v.id, 'UNIT_ARCHIVED' AS reason FROM vehicles v JOIN units u ON u.id = v.unitId
        WHERE v.societyId = :societyId AND v.status IN (:statuses) AND u.status = 'ARCHIVED'
       UNION
       SELECT v.id, 'RESIDENT_LEFT' AS reason FROM vehicles v JOIN units u ON u.id = v.unitId
        WHERE v.societyId = :societyId AND v.status IN (:statuses) AND u.status <> 'ARCHIVED' AND v.ownerResidentId IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM unit_residents ur WHERE ur.societyId = v.societyId AND ur.unitId = v.unitId
                AND ur.residentId = v.ownerResidentId AND (ur.toDate IS NULL OR ur.toDate >= :today))
       ORDER BY id`,
      { replacements: { societyId, statuses: [...REGISTERED_STATUSES], today }, type: QueryTypes.SELECT },
    );
    let n = 0;
    for (const r of rows) {
      try {
        const changed = await parkingTx(async t => {
          const v = await Vehicle.findOne({
            where: { id: Number(r.id), societyId },
            transaction: t,
            lock: t.LOCK.UPDATE,
          });
          if (!v || !REGISTERED_STATUSES.includes(v.status)) return false;
          await lifecycle.deactivateVehicle(ctx, v, r.reason, t, { source: 'system' });
          unitChangedAfterCommit(t, v.unitId);
          return true;
        });
        if (changed) n++;
      } catch (err) {
        logger.error({ err, societyId, vehicleId: r.id }, 'parking:reconcile-residents row failed');
      }
    }
    return n;
  });
}

// ------------------------------------------------------------------ retention (BR-19-65)
const ANON_DISPLAY = '[removed]';

/** INACTIVE / REJECTED vehicles older than `parking.inactiveVehicleRetentionDays` → anonymised; their files deleted through module 01 after commit. */
async function anonymiseVehicles(ctx: Ctx, societyId: number): Promise<number> {
  const s = await parkingSettings(societyId);
  const cutoff = new Date(now().getTime() - s.inactiveVehicleRetentionDays * 86_400_000);
  let n = 0;
  for (;;) {
    const batch = await Vehicle.findAll({
      where: {
        societyId,
        status: { [Op.in]: ['INACTIVE', 'REJECTED'] },
        anonymisedAt: null,
        [Op.and]: [
          sequelize.where(
            sequelize.fn(
              'COALESCE',
              sequelize.col('deactivatedAt'),
              sequelize.col('verifiedAt'),
              sequelize.col('updatedAt'),
            ),
            { [Op.lt]: cutoff },
          ),
        ],
      },
      attributes: ['id'],
      order: [['id', 'ASC']],
      limit: LIMITS.retentionBatch,
    });
    if (!batch.length) break;
    for (const b of batch)
      await parkingTx(async t => {
        const v = await Vehicle.findOne({
          where: { id: b.id, societyId },
          transaction: t,
          lock: t.LOCK.UPDATE,
        });
        if (!v || v.anonymisedAt || !['INACTIVE', 'REJECTED'].includes(v.status)) return;
        const files = [v.rcFileId, v.insuranceFileId, v.pucFileId].filter((x): x is number => !!x);
        await v.update(
          {
            regNo: null,
            regNoDisplay: ANON_DISPLAY,
            make: null,
            model: null,
            colour: null,
            rcFileId: null,
            insuranceFileId: null,
            pucFileId: null,
            ownerResidentId: null,
            anonymisedAt: now(),
            version: v.version + 1,
          },
          { transaction: t },
        );
        await auditParking(ctx, t, {
          action: AUDIT.vehicleAnonymised,
          entityType: ENTITY.vehicle,
          entityId: v.id,
          after: { anonymisedAt: v.anonymisedAt, filesDeleted: files.length },
        });
        t.afterCommit(async () => {
          for (const f of files)
            await parkingPorts()
              .files.deleteForRetention(f)
              .catch(err => logger.warn({ err, fileId: f }, 'parking retention: file delete failed'));
        });
        vehiclesChangedAfterCommit(t, societyId);
        touchReports(t, societyId);
        n++;
      });
    if (batch.length < LIMITS.retentionBatch) break;
  }
  return n;
}

/** Violation photos unlinked 365 days after a final state (files deleted after commit). */
async function purgeViolationPhotos(societyId: number): Promise<number> {
  const cutoff = new Date(now().getTime() - LIMITS.violationPhotoRetentionDays * 86_400_000);
  let n = 0;
  for (;;) {
    const batch = await ParkingViolation.findAll({
      where: {
        societyId,
        status: { [Op.in]: ['RESOLVED', 'DISMISSED'] },
        photosPurgedAt: null,
        resolvedAt: { [Op.lt]: cutoff },
        [Op.and]: [
          sequelize.where(sequelize.fn('JSON_LENGTH', sequelize.col('photoFileIds')), { [Op.gt]: 0 }),
        ],
      },
      attributes: ['id'],
      order: [['id', 'ASC']],
      limit: LIMITS.retentionBatch,
    });
    if (!batch.length) break;
    for (const b of batch)
      await parkingTx(async t => {
        const row = await ParkingViolation.findOne({
          where: { id: b.id, societyId },
          transaction: t,
          lock: t.LOCK.UPDATE,
        });
        if (!row || row.photosPurgedAt) return;
        const files = [...(row.photoFileIds ?? [])];
        await row.update(
          { photoFileIds: [], photosPurgedAt: now(), version: row.version + 1 },
          { transaction: t },
        );
        t.afterCommit(async () => {
          for (const f of files)
            await parkingPorts()
              .files.deleteForRetention(f)
              .catch(err => logger.warn({ err, fileId: f }, 'parking retention: photo delete failed'));
        });
        n++;
      });
    if (batch.length < LIMITS.retentionBatch) break;
  }
  return n;
}

/** Ended or cancelled guest allotments drop `guestName` and `guestRegNo` 90 days after they ended. */
async function dropGuestNames(societyId: number): Promise<number> {
  const cutoff = new Date(now().getTime() - LIMITS.guestRetentionDays * 86_400_000);
  let n = 0;
  for (;;) {
    const [, meta] = await sequelize.query(
      `UPDATE slot_allotments SET guestName = NULL, guestRegNo = NULL, version = version + 1, updatedAt = :at
        WHERE societyId = :societyId AND tenure = 'GUEST' AND status IN ('ENDED','CANCELLED')
          AND (guestName IS NOT NULL OR guestRegNo IS NOT NULL) AND COALESCE(endedAt, guestEndsAt) < :cutoff
        LIMIT ${LIMITS.retentionBatch}`,
      { replacements: { societyId, cutoff, at: now() } },
    );
    const changed = Number((meta as { affectedRows?: number })?.affectedRows ?? 0);
    n += changed;
    if (changed < LIMITS.retentionBatch) break;
  }
  return n;
}

export async function runRetention(): Promise<number> {
  const ids = await societiesWith(
    `SELECT societyId FROM vehicles WHERE status IN ('INACTIVE','REJECTED') AND anonymisedAt IS NULL
     UNION SELECT societyId FROM parking_violations WHERE photosPurgedAt IS NULL AND status IN ('RESOLVED','DISMISSED')
     UNION SELECT societyId FROM slot_allotments WHERE tenure = 'GUEST' AND status IN ('ENDED','CANCELLED')
       AND (guestName IS NOT NULL OR guestRegNo IS NOT NULL)`,
  );
  return perSociety(JOBS.retention, ids, async (ctx, societyId) => {
    const a = await anonymiseVehicles(ctx, societyId);
    const b = await purgeViolationPhotos(societyId);
    const c = await dropGuestNames(societyId);
    return a + b + c;
  });
}

/** One line in `registerParkingJobs()`. */
export function registerVehicleJobs(): void {
  registerProcessor(PARKING_QUEUE, JOBS.documentReminders, async () => runDocumentReminders());
  registerProcessor(PARKING_QUEUE, JOBS.stickerRenewals, async () => runStickerRenewals());
  registerProcessor(PARKING_QUEUE, JOBS.reconcileResidents, async () => runReconcileResidents());
  registerProcessor(PARKING_QUEUE, JOBS.retention, async () => runRetention());
  for (const j of [
    JOBS.documentReminders,
    JOBS.stickerRenewals,
    JOBS.reconcileResidents,
    JOBS.retention,
  ] as const)
    registerRepeatable(PARKING_QUEUE, j, JOB_SCHEDULE[j]);
}
