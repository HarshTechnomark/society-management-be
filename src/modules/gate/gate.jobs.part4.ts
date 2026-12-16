import { Op, type Transaction } from 'sequelize';
import {
  BlacklistEntry,
  Delivery,
  KeyRegisterEntry,
  Society,
  Visitor,
  VisitorEntry,
  VisitorPass,
  sequelize,
} from '../../models';
import { now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import { registerProcessor, registerRepeatable } from '../../lib/queue';
import { audit } from '../../utils/audit';
import type { Ctx } from '../../types/context';
import type { JobTag } from '../societies/societies.types';
import { entitlements } from '../subscriptions/subscriptions.public';
import {
  AUDIT,
  ENT,
  ENTITY,
  GATE_QUEUE,
  JOBS,
  JOB_TAG,
  LIMITS,
  NOTIFY,
  PERM,
  RT,
  roomGate,
  roomUnit,
} from './gate.constants';
import { maskMobile } from './gate.crypto';
import { deliveryCode } from './gate.deliveries.core';
import { gatePorts } from './gate.ports';
import {
  approvedNotArrived,
  autoExitDue,
  deliveryReminderDue,
  localDate,
  overstayDue,
  passExpiry,
} from './gate.rules';
import {
  emitAfterCommit,
  gateSettings,
  notifyAfterCommit,
  societyCtx,
  softHook,
  touchReports,
  unitLabels,
} from './gate.shared';
import { entryMachine, passMachine } from './gate.state';
import { societyAllowed } from './gate.jobs';

/**
 * Part 17.4 jobs of queue `gate` (9.1): `approved-not-arrived`, `auto-exit`, `overstay-check`, `pass-expiry`, `delivery-reminders`, `key-overdue`,
 * `retention-purge`, `conflict-digest`. Each run sweeps every society the job's tag allows (BR-05-14), works in batches, re-reads each row under a lock
 * and exits when the work is already done (BR-01-14). Every `run…` takes the time so tests can call it directly; it returns what it changed.
 */
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const BATCH = 500;

/** Societies a job with this tag may touch (BR-05-14 through `societyAllowed`), among `ids` (every society when omitted). */
async function allowed(tag: JobTag, ids?: number[]): Promise<Set<number>> {
  const list = ids ? [...new Set(ids)] : (await Society.findAll({ attributes: ['id'] })).map(r => r.id!);
  const out = new Set<number>();
  for (const id of list) if (await societyAllowed(id, tag)) out.add(id);
  return out;
}
const tagOf = (job: (typeof JOBS)[keyof typeof JOBS]): JobTag => JOB_TAG[job];
const ctxCache = async (cache: Map<number, Ctx>, societyId: number, job: string): Promise<Ctx> => {
  let c = cache.get(societyId);
  if (!c) {
    c = await societyCtx(societyId, `gate:${job}`);
    cache.set(societyId, c);
  }
  return c;
};

/** Entry fan-out of a job change: gate room (masked mobile) and the unit room (9.3). */
async function emitEntryChange(
  t: Transaction,
  e: VisitorEntry,
  extra: Record<string, unknown> = {},
): Promise<void> {
  const v = await Visitor.findByPk(e.visitorId, { attributes: ['name', 'mobile'], transaction: t });
  const label = e.unitId ? ((await unitLabels(e.societyId, [e.unitId], t)).get(e.unitId) ?? null) : null;
  emitAfterCommit(t, roomGate(e.societyId), RT.gateVisitorUpdated, {
    entryId: e.id,
    status: e.status,
    unitLabel: label,
    visitorName: v?.name ?? 'Visitor',
    mobileMasked: maskMobile(v?.mobile ?? null),
    decidedByName: e.decidedByName,
    ...extra,
  });
  if (e.unitId)
    emitAfterCommit(t, roomUnit(e.unitId), RT.visitorUpdated, {
      entryId: e.id,
      status: e.status,
      decidedByName: e.decidedByName,
    });
  touchReports(t, e.societyId);
}

// ------------------------------------------------------------------ approved-not-arrived (BR-17-22)
/** APPROVED entries not checked in within 60 minutes of the approval → CANCELLED (`decisionNote = 'Did not arrive'`). */
export async function runApprovedNotArrived(at: Date = now()): Promise<number> {
  const due = await VisitorEntry.findAll({
    where: {
      status: 'APPROVED',
      decidedAt: { [Op.lt]: new Date(at.getTime() - LIMITS.checkInWindowMinutes * MIN) },
    },
    attributes: ['id', 'societyId'],
    limit: BATCH,
  });
  const ok = await allowed(
    tagOf(JOBS.approvedNotArrived),
    due.map(d => d.societyId),
  );
  const ctxs = new Map<number, Ctx>();
  let n = 0;
  for (const d of due) {
    if (!ok.has(d.societyId)) continue;
    const ctx = await ctxCache(ctxs, d.societyId, JOBS.approvedNotArrived);
    n += await sequelize.transaction(async t => {
      const e = await VisitorEntry.findOne({ where: { id: d.id }, transaction: t, lock: t.LOCK.UPDATE });
      if (!e || e.status !== 'APPROVED' || !approvedNotArrived(e.decidedAt, at)) return 0;
      e.status = entryMachine.assert(e.status, 'NOT_ARRIVED');
      e.decisionNote = 'Did not arrive';
      e.version += 1;
      await e.save({ transaction: t });
      await audit(
        ctx,
        {
          action: AUDIT.entryCancelled,
          entityType: ENTITY.visitorEntry,
          entityId: e.id,
          before: { status: 'APPROVED' },
          after: { status: e.status, reason: 'NOT_ARRIVED' },
          reason: 'Did not arrive',
          societyId: e.societyId,
        },
        t,
      );
      await emitEntryChange(t, e);
      return 1;
    });
  }
  return n;
}

// ------------------------------------------------------------------ auto-exit (BR-17-26)
/** INSIDE entries past `visitors.autoExitAfterHours` (overnight: 36 h) → AUTO_EXITED; one summary audit row per society per run. */
export async function runAutoExit(at: Date = now()): Promise<number> {
  const due = await VisitorEntry.findAll({
    where: { status: 'INSIDE', checkedInAt: { [Op.lte]: new Date(at.getTime() - 6 * HOUR) } },
    attributes: ['id', 'societyId'],
    order: [['checkedInAt', 'ASC']],
    limit: BATCH,
  });
  const ok = await allowed(
    tagOf(JOBS.autoExit),
    due.map(d => d.societyId),
  );
  const done = new Map<number, number[]>();
  const ctxs = new Map<number, Ctx>();
  for (const d of due) {
    if (!ok.has(d.societyId)) continue;
    const hours = Number((await gateSettings(d.societyId)).autoExitAfterHours);
    const ctx = await ctxCache(ctxs, d.societyId, JOBS.autoExit);
    const changed = await sequelize.transaction(async t => {
      const e = await VisitorEntry.findOne({ where: { id: d.id }, transaction: t, lock: t.LOCK.UPDATE });
      if (!e || e.status !== 'INSIDE' || !autoExitDue(e, hours, at)) return false;
      e.status = entryMachine.assert(e.status, 'AUTO_EXIT');
      e.checkedOutAt = at;
      e.version += 1;
      await e.save({ transaction: t });
      await softHook('guestParking.checkOut', () => gatePorts().parking.guestCheckOut(ctx, e.id, t));
      await emitEntryChange(t, e);
      return true;
    });
    if (changed) done.set(d.societyId, [...(done.get(d.societyId) ?? []), d.id]);
  }
  for (const [societyId, ids] of done)
    await audit(await ctxCache(ctxs, societyId, JOBS.autoExit), {
      action: AUDIT.entryAutoExited,
      entityType: ENTITY.visitorEntry,
      entityId: ids[0]!,
      entityLabel: `${ids.length} entries`,
      after: { count: ids.length, entryIds: ids.slice(0, 100) },
      societyId,
    });
  return [...done.values()].reduce((a, b) => a + b.length, 0);
}

// ------------------------------------------------------------------ overstay-check (BR-17-25, Premium)
export async function runOverstayCheck(at: Date = now()): Promise<number> {
  const due = await VisitorEntry.findAll({
    where: {
      status: 'INSIDE',
      isOvernight: false,
      overstayAlertedAt: null,
      checkedInAt: { [Op.lte]: new Date(at.getTime() - 5 * MIN) },
    },
    attributes: ['id', 'societyId'],
    limit: BATCH,
  });
  const ok = await allowed(
    tagOf(JOBS.overstayCheck),
    due.map(d => d.societyId),
  );
  const plan = new Map<number, boolean>();
  let n = 0;
  for (const d of due) {
    if (!ok.has(d.societyId)) continue;
    if (!plan.has(d.societyId))
      plan.set(d.societyId, await entitlements.isFeatureOn(d.societyId, ENT.overstay as never));
    if (!plan.get(d.societyId)) continue;
    const limits = (await gateSettings(d.societyId)).overstayMinutes;
    n += await sequelize.transaction(async t => {
      const e = await VisitorEntry.findOne({ where: { id: d.id }, transaction: t, lock: t.LOCK.UPDATE });
      if (!e || e.status !== 'INSIDE' || !overstayDue(e, limits, at)) return 0;
      e.overstayAlertedAt = at;
      await e.save({ transaction: t });
      const v = await Visitor.findByPk(e.visitorId, { attributes: ['name', 'mobile'], transaction: t });
      const label = e.unitId ? ((await unitLabels(e.societyId, [e.unitId], t)).get(e.unitId) ?? null) : null;
      const minutes = Math.floor((at.getTime() - e.checkedInAt!.getTime()) / MIN);
      if (e.unitId)
        notifyAfterCommit(
          t,
          NOTIFY.visitorOverstay,
          [{ unitId: e.unitId }],
          { entryId: e.id, visitorName: v?.name ?? 'Visitor', unitLabel: label, minutes },
          { societyId: e.societyId, dedupeKey: `overstay:${e.id}` },
        );
      emitAfterCommit(t, roomGate(e.societyId), RT.gateVisitorUpdated, {
        entryId: e.id,
        status: e.status,
        unitLabel: label,
        visitorName: v?.name ?? 'Visitor',
        mobileMasked: maskMobile(v?.mobile ?? null),
        decidedByName: e.decidedByName,
        overstay: true,
        minutes,
      });
      return 1;
    });
  }
  return n;
}

// ------------------------------------------------------------------ pass-expiry (9.1)
/** ACTIVE passes past expiry (+ grace) → EXPIRED; blacklist entries past `expiresAt` → REMOVED (`removeReason = EXPIRED`). */
export async function runPassExpiry(at: Date = now()): Promise<{ passes: number; blacklist: number }> {
  const candidates = await VisitorPass.findAll({
    where: {
      status: 'ACTIVE',
      [Op.or]: [
        { passType: 'ONE_TIME', validUntil: { [Op.lt]: at } },
        { passType: 'RECURRING', endDate: { [Op.lte]: localDate(at) } },
      ],
    },
    attributes: ['id', 'societyId'],
    limit: BATCH,
  });
  const ok = await allowed(
    tagOf(JOBS.passExpiry),
    candidates.map(c => c.societyId),
  );
  const done = new Map<number, number[]>();
  const ctxs = new Map<number, Ctx>();
  for (const c of candidates) {
    if (!ok.has(c.societyId)) continue;
    const grace = Number((await gateSettings(c.societyId)).passGraceMinutes) * MIN;
    const changed = await sequelize.transaction(async t => {
      const p = await VisitorPass.findOne({ where: { id: c.id }, transaction: t, lock: t.LOCK.UPDATE });
      if (!p || p.status !== 'ACTIVE' || passExpiry(p as never).getTime() + grace > at.getTime())
        return false;
      p.status = passMachine.assert(p.status, 'EXPIRE');
      p.version += 1;
      await p.save({ transaction: t });
      emitAfterCommit(t, roomGate(p.societyId), RT.passChanged, { passId: p.id, status: p.status });
      touchReports(t, p.societyId);
      return true;
    });
    if (changed) done.set(c.societyId, [...(done.get(c.societyId) ?? []), c.id]);
  }
  for (const [societyId, ids] of done)
    await audit(await ctxCache(ctxs, societyId, JOBS.passExpiry), {
      action: AUDIT.passExpired,
      entityType: ENTITY.visitorPass,
      entityId: ids[0]!,
      entityLabel: `${ids.length} passes`,
      after: { count: ids.length, passIds: ids.slice(0, 100) },
      societyId,
    });
  const bl = await BlacklistEntry.findAll({
    where: { status: 'ACTIVE', expiresAt: { [Op.lte]: at } },
    attributes: ['id', 'societyId'],
    limit: BATCH,
  });
  const okBl = await allowed(
    tagOf(JOBS.passExpiry),
    bl.map(b => b.societyId),
  );
  let removed = 0;
  for (const b of bl) {
    if (!okBl.has(b.societyId)) continue;
    const ctx = await ctxCache(ctxs, b.societyId, JOBS.passExpiry);
    removed += await sequelize.transaction(async t => {
      const row = await BlacklistEntry.findOne({ where: { id: b.id }, transaction: t, lock: t.LOCK.UPDATE });
      if (!row || row.status !== 'ACTIVE' || !row.expiresAt || row.expiresAt.getTime() > at.getTime())
        return 0;
      row.status = 'REMOVED';
      row.removedAt = at;
      row.removeReason = 'EXPIRED';
      row.mobileEnc = null;
      row.version += 1;
      await row.save({ transaction: t });
      await audit(
        ctx,
        {
          action: AUDIT.blacklistRemoved,
          entityType: ENTITY.blacklist,
          entityId: row.id,
          before: { status: 'ACTIVE' },
          after: { status: 'REMOVED', removeReason: 'EXPIRED' },
          reason: 'EXPIRED',
          societyId: row.societyId,
        },
        t,
      );
      // module 20 hook for visitor mobile entries (entries created by `blacklist.add` belong to module 20 and are skipped)
      if (row.mobileHash && row.subjectType === 'VISITOR')
        await softHook('staff.onBlacklistChanged', () =>
          gatePorts().staff.onBlacklistChanged(t, row.societyId, {
            mobile: null,
            entryId: row.id,
            active: false,
          }),
        );
      emitAfterCommit(t, roomGate(row.societyId), RT.blacklistChanged, {
        entryId: row.id,
        status: 'REMOVED',
      });
      return 1;
    });
  }
  return { passes: [...done.values()].reduce((a, b) => a + b.length, 0), blacklist: removed };
}

// ------------------------------------------------------------------ delivery-reminders (BR-17-36)
export async function runDeliveryReminders(at: Date = now()): Promise<{ reminded: number; aged: number }> {
  const rows = await Delivery.findAll({
    where: {
      status: 'AT_GATE',
      receivedAt: { [Op.lte]: new Date(at.getTime() - LIMITS.perishableReminderHours * HOUR) },
    },
    attributes: ['id', 'societyId'],
    order: [['receivedAt', 'ASC']],
    limit: BATCH,
  });
  const ok = await allowed(
    tagOf(JOBS.deliveryReminders),
    rows.map(r => r.societyId),
  );
  let reminded = 0;
  let aged = 0;
  for (const r of rows) {
    if (!ok.has(r.societyId)) continue;
    const s = await gateSettings(r.societyId);
    await sequelize.transaction(async t => {
      const d = await Delivery.findOne({ where: { id: r.id }, transaction: t, lock: t.LOCK.UPDATE });
      if (!d || d.status !== 'AT_GATE') return;
      const due = deliveryReminderDue(d, Number(s.deliveryReminderHours), Number(s.deliveryEscalateDays), at);
      if (!due.remind && !due.aged) return;
      const label = (await unitLabels(d.societyId, [d.unitId], t)).get(d.unitId) ?? null;
      const ageDays = Math.floor((at.getTime() - d.receivedAt.getTime()) / DAY);
      const data = { deliveryId: d.id, courierName: d.courierName, unitLabel: label, ageDays };
      if (due.remind) {
        d.remindersSent += 1;
        d.lastReminderAt = at;
        notifyAfterCommit(
          t,
          NOTIFY.deliveryReminder,
          [{ unitId: d.unitId }],
          { ...data, collectCode: deliveryCode(d) },
          { societyId: d.societyId, dedupeKey: `parcel-reminder:${d.id}:${d.remindersSent}` },
        );
        reminded += 1;
      }
      if (due.aged) {
        d.agedAlertedAt = at;
        notifyAfterCommit(t, NOTIFY.deliveryAged, [{ permission: PERM.visitorsEdit }], data, {
          societyId: d.societyId,
          dedupeKey: `parcel-aged:${d.id}`,
        });
        aged += 1;
      }
      await d.save({ transaction: t });
    });
  }
  return { reminded, aged };
}

// ------------------------------------------------------------------ key-overdue (BR-17-56)
export async function runKeyOverdue(at: Date = now()): Promise<number> {
  const rows = await KeyRegisterEntry.findAll({
    where: { status: 'OUT', overdueAlertedAt: null, dueBackAt: { [Op.lt]: at } },
    attributes: ['id', 'societyId'],
    limit: BATCH,
  });
  const ok = await allowed(
    tagOf(JOBS.keyOverdue),
    rows.map(r => r.societyId),
  );
  let n = 0;
  for (const r of rows) {
    if (!ok.has(r.societyId)) continue;
    n += await sequelize.transaction(async t => {
      const k = await KeyRegisterEntry.findOne({ where: { id: r.id }, transaction: t, lock: t.LOCK.UPDATE });
      if (!k || k.status !== 'OUT' || k.overdueAlertedAt || k.dueBackAt.getTime() >= at.getTime()) return 0;
      k.overdueAlertedAt = at;
      await k.save({ transaction: t });
      const data = {
        keyEntryId: k.id,
        keyLabel: k.keyLabel,
        keyTag: k.keyTag,
        issuedToName: k.issuedToName,
        dueBackAt: k.dueBackAt.toISOString(),
      };
      notifyAfterCommit(t, NOTIFY.keyOverdue, [k.issuedByUserId, { permission: PERM.cardsEdit }], data, {
        societyId: k.societyId,
        dedupeKey: `key-overdue:${k.id}`,
      });
      if (k.issuedToMobile)
        notifyAfterCommit(t, NOTIFY.keyOverdue, [{ mobile: k.issuedToMobile }], data, {
          societyId: k.societyId,
          channels: ['SMS'],
          dedupeKey: `key-overdue-holder:${k.id}`,
        });
      return 1;
    });
  }
  return n;
}

// ------------------------------------------------------------------ retention-purge (BR-17-60, every plan)
export interface RetentionResult {
  entryPhotos: number;
  deliveryPhotos: number;
  visitorsAnonymised: number;
  collectorNames: number;
  keyMobiles: number;
}
export async function runRetentionPurge(at: Date = now()): Promise<RetentionResult> {
  const out: RetentionResult = {
    entryPhotos: 0,
    deliveryPhotos: 0,
    visitorsAnonymised: 0,
    collectorNames: 0,
    keyMobiles: 0,
  };
  const ok = await allowed(tagOf(JOBS.retentionPurge));
  const photoCut = new Date(at.getTime() - LIMITS.photoDays * DAY);
  const files = gatePorts().files;
  for (const [model, key] of [
    [VisitorEntry, 'entryPhotos'],
    [Delivery, 'deliveryPhotos'],
  ] as const) {
    const rows = (await (model as typeof VisitorEntry).findAll({
      where: { photoFileId: { [Op.ne]: null }, createdAt: { [Op.lt]: photoCut } },
      attributes: ['id', 'societyId', 'photoFileId'],
      limit: BATCH,
    })) as unknown as { id: number; societyId: number; photoFileId: number }[];
    const purge = rows.filter(r => ok.has(r.societyId));
    for (const r of purge) {
      try {
        await files.deleteForRetention(r.photoFileId);
      } catch (err) {
        logger.warn({ err, fileId: r.photoFileId }, 'gate retention: file delete failed');
        continue;
      }
      await (model as typeof VisitorEntry).update(
        { photoFileId: null },
        { where: { id: r.id, photoFileId: r.photoFileId } },
      );
      out[key] += 1;
    }
  }
  const ctxs = new Map<number, Ctx>();
  for (const societyId of ok) {
    const days = Number((await gateSettings(societyId)).retentionDays);
    const cut = new Date(at.getTime() - days * DAY);
    const old = await Visitor.findAll({
      where: { societyId, anonymisedAt: null, lastVisitAt: { [Op.lt]: cut } },
      attributes: ['id'],
      limit: BATCH,
    });
    if (old.length) {
      const [n] = await Visitor.update(
        { name: 'Anonymised visitor', mobile: null, mobileHash: null, company: null, anonymisedAt: at },
        { where: { id: { [Op.in]: old.map(v => v.id) }, anonymisedAt: null, lastVisitAt: { [Op.lt]: cut } } },
      );
      out.visitorsAnonymised += n;
      if (n)
        await audit(await ctxCache(ctxs, societyId, JOBS.retentionPurge), {
          action: AUDIT.visitorAnonymised,
          entityType: ENTITY.visitor,
          entityId: old[0]!.id,
          entityLabel: `${n} visitors`,
          after: { count: n, retentionDays: days },
          societyId,
        });
    }
    const [c] = await Delivery.update(
      { collectedByName: null },
      { where: { societyId, collectedByName: { [Op.ne]: null }, collectedAt: { [Op.lt]: cut } } },
    );
    out.collectorNames += c;
    const [k] = await KeyRegisterEntry.update(
      { issuedToMobile: null },
      {
        where: {
          societyId,
          status: 'RETURNED',
          issuedToMobile: { [Op.ne]: null },
          returnedAt: { [Op.lt]: cut },
        },
      },
    );
    out.keyMobiles += k;
  }
  return out;
}

// ------------------------------------------------------------------ conflict-digest (9.1, BR-17-58)
/** Entries with a `syncConflict` changed in the last 24 hours → `gate.sync_conflicts` to `security.guards.edit` holders (once per society per date). */
export async function runConflictDigest(at: Date = now()): Promise<number> {
  const rows = (await VisitorEntry.findAll({
    where: { syncConflict: { [Op.ne]: null }, updatedAt: { [Op.gte]: new Date(at.getTime() - DAY) } },
    attributes: ['societyId', [sequelize.fn('COUNT', sequelize.col('id')), 'n']],
    group: ['societyId'],
    raw: true,
  })) as unknown as { societyId: number; n: number }[];
  const ok = await allowed(
    tagOf(JOBS.conflictDigest),
    rows.map(r => r.societyId),
  );
  const date = localDate(at);
  let sent = 0;
  for (const r of rows) {
    if (!ok.has(r.societyId) || !Number(r.n)) continue;
    await sequelize.transaction(async t =>
      notifyAfterCommit(
        t,
        NOTIFY.syncConflicts,
        [{ permission: PERM.guardsEdit }],
        { count: Number(r.n), date },
        { societyId: r.societyId, dedupeKey: `gate-conflicts:${r.societyId}:${date}` },
      ),
    );
    sent += 1;
  }
  return sent;
}

/** One line in `gate.jobs.ts` calls this (part 17.4). */
export function registerPart4Jobs(): void {
  const jobs: [string, () => Promise<unknown>, Parameters<typeof registerRepeatable>[2]][] = [
    [JOBS.approvedNotArrived, () => runApprovedNotArrived(), { everyMs: 5 * MIN }],
    [JOBS.autoExit, () => runAutoExit(), { hourlyAtMinute: 7 }],
    [JOBS.overstayCheck, () => runOverstayCheck(), { everyMs: 5 * MIN }],
    [JOBS.passExpiry, () => runPassExpiry(), { everyMs: 15 * MIN }],
    [JOBS.deliveryReminders, () => runDeliveryReminders(), { hourlyAtMinute: 0 }],
    [JOBS.keyOverdue, () => runKeyOverdue(), { everyMs: 15 * MIN }],
    [JOBS.retentionPurge, () => runRetentionPurge(), { dailyAtIst: '02:30' }],
    [JOBS.conflictDigest, () => runConflictDigest(), { dailyAtIst: '08:00' }],
  ];
  for (const [name, run, schedule] of jobs) {
    registerProcessor(GATE_QUEUE, name, async () => {
      await run();
    });
    registerRepeatable(GATE_QUEUE, name, schedule);
  }
}
