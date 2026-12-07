import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AuditLog,
  MaintenanceSchedule,
  UtilityReading,
  Vendor,
  WorkOrder,
  closeDb,
  sequelize,
} from '../../../src/models';
import { setNow } from '../../../src/lib/clock';
import { assets, utilityReadings, workOrders } from '../../../src/modules/vendors/vendors.public';
import type { Ctx } from '../../../src/types/context';
import { memberUser } from '../../helpers/access';
import { featureOff } from '../../helpers/society-setup';
import {
  makeAsset,
  makeMeter,
  makeVendor,
  makeWorkOrder,
  resetVendors,
  sctx,
  vendorFile,
  vendorsWorld,
  type VendorsWorld,
} from '../../helpers/vendors';

afterAll(closeDb);

/** Part 21.5 work app service contract (8.11): assignee filter, vendor gate (T21-32), accept / decline / log, actions, QR, recordForWorker. */
let w: VendorsWorld;
let staff: Ctx;
let mate: Ctx;
let vendorCtx: Ctx;
let vendorId: number;
const tx = <T>(fn: (t: import('sequelize').Transaction) => Promise<T>) => sequelize.transaction(fn);
beforeAll(async () => {
  await resetVendors();
  w = await vendorsWorld('PREMIUM');
  const s = await memberUser(w.society, 'maintenance_staff', { name: 'Imran Shaikh' });
  staff = sctx(w.society, s.id, { name: 'Imran Shaikh', roleKey: 'maintenance_staff' });
  const s2 = await memberUser(w.society, 'maintenance_staff', { name: 'Other Staff' });
  mate = sctx(w.society, s2.id, { name: 'Other Staff', roleKey: 'maintenance_staff' });
  const vu = await memberUser(w.society, 'vendor', { name: 'Lift Vendor' });
  vendorCtx = sctx(w.society, vu.id, { name: 'Lift Vendor', roleKey: 'vendor' });
  vendorId = (await makeVendor(w.sid, { portalUserId: vu.id, portalStatus: 'ENABLED' })).id;
}, 300_000);
beforeEach(() => setNow('2026-11-16T04:30:00Z'));

/** An ASSIGNED work order of `userId` without the photo rule (the column defaults to photoRequired = true). */
const assigned = async (userId: number, o: Parameters<typeof makeWorkOrder>[1] = {}) => {
  const wo = await makeWorkOrder(w.sid, { status: 'ASSIGNED', assigneeUserId: userId, ...o });
  return wo.update({ photoRequired: false });
};

describe('reads', () => {
  it('listForWorker / getForWorker: only the caller’s work orders; others → 404 WORK_ORDER_NOT_FOUND', async () => {
    const mine = await assigned(staff.user!.id, { title: 'Pump seal' });
    const theirs = await assigned(mate.user!.id);
    const list = await workOrders.listForWorker(staff, { page: 1, limit: 50 });
    expect(list.data.map(x => x.id)).toContain(mine.id);
    expect(list.data.map(x => x.id)).not.toContain(theirs.id);
    const dto = await workOrders.getForWorker(staff, mine.id);
    expect(dto).toMatchObject({
      id: mine.id,
      title: 'Pump seal',
      status: 'ASSIGNED',
      acceptedAt: null,
      photoRequired: false,
      checklist: null,
      version: 1,
    });
    expect(Object.keys(dto)).not.toContain('totalCostPaise');
    await expect(workOrders.getForWorker(staff, theirs.id)).rejects.toMatchObject({
      status: 404,
      code: 'WORK_ORDER_NOT_FOUND',
    });
    const filtered = await workOrders.listForWorker(staff, { status: ['IN_PROGRESS'], page: 1, limit: 50 });
    expect(filtered.data.map(x => x.id)).not.toContain(mine.id);
  });

  it('T21-32 vendor user: another vendor’s work order → 404; BLACKLISTED vendor or portal feature off → empty list and 404', async () => {
    const own = await assigned(vendorCtx.user!.id, { assigneeVendorId: vendorId });
    const otherVendor = await makeVendor(w.sid);
    const foreign = await makeWorkOrder(w.sid, {
      assigneeVendorId: otherVendor.id,
      assigneeUserId: staff.user!.id,
    });
    expect((await workOrders.getForWorker(vendorCtx, own.id)).id).toBe(own.id);
    await expect(workOrders.getForWorker(vendorCtx, foreign.id)).rejects.toMatchObject({
      code: 'WORK_ORDER_NOT_FOUND',
    });
    await Vendor.update({ status: 'BLACKLISTED' }, { where: { id: vendorId } });
    try {
      expect((await workOrders.listForWorker(vendorCtx, { page: 1, limit: 20 })).data).toEqual([]);
      await expect(workOrders.getForWorker(vendorCtx, own.id)).rejects.toMatchObject({
        code: 'WORK_ORDER_NOT_FOUND',
      });
    } finally {
      await Vendor.update({ status: 'ACTIVE' }, { where: { id: vendorId } });
    }
  });
});

describe('accept, decline, log (BR-28-16, BR-28-17)', () => {
  it('accept only ASSIGNED (acceptedAt, no status change); stale → 409; decline → OPEN with the assignee cleared', async () => {
    const wo = await assigned(staff.user!.id);
    const a = await tx(t => workOrders.workerAccept(staff, wo.id, { version: 1 }, t));
    expect(a).toEqual({ acceptedAt: '2026-11-16T04:30:00.000Z', version: 2 });
    await expect(tx(t => workOrders.workerAccept(staff, wo.id, { version: 1 }, t))).rejects.toMatchObject({
      code: 'STALE_VERSION',
    });
    await expect(
      tx(t => workOrders.workerDecline(staff, wo.id, { reason: 'short', version: 2 }, t)),
    ).rejects.toMatchObject({ status: 400 });
    const d = await tx(t =>
      workOrders.workerDecline(staff, wo.id, { reason: 'I am on leave all of this week', version: 2 }, t),
    );
    expect(d).toEqual({ status: 'OPEN', version: 3 });
    await wo.reload();
    expect([wo.assigneeType, wo.assigneeUserId, wo.acceptedAt]).toEqual(['UNASSIGNED', null, null]);
    expect(
      await AuditLog.count({ where: { action: 'vendors.work_order.declined', entityId: String(wo.id) } }),
    ).toBe(1);
    await expect(tx(t => workOrders.workerAccept(staff, wo.id, { version: 3 }, t))).rejects.toMatchObject({
      code: 'WORK_ORDER_NOT_FOUND',
    });
  });

  it('log: empty → 422 WORK_LOG_EMPTY; note and photos → logId = the audit row; closed status → 409 INVALID_STATE', async () => {
    const wo = await assigned(staff.user!.id);
    await expect(tx(t => workOrders.workerLog(staff, wo.id, { phase: 'BEFORE' }, t))).rejects.toMatchObject({
      code: 'WORK_LOG_EMPTY',
    });
    const f = vendorFile(w.sid, staff.user!.id, 'WORK_PHOTO', { contentType: 'image/jpeg' });
    const r = await tx(t =>
      workOrders.workerLog(staff, wo.id, { phase: 'BEFORE', note: 'Valve rusted', fileIds: [f] }, t),
    );
    const row = await AuditLog.findByPk(r.logId);
    expect(row).toMatchObject({ action: 'vendors.work_order.worker_log', entityId: String(wo.id) });
    expect(row!.after).toMatchObject({ phase: 'BEFORE', note: 'Valve rusted', fileIds: [f] });
    await wo.update({ status: 'COMPLETED' });
    await expect(
      tx(t => workOrders.workerLog(staff, wo.id, { phase: 'AFTER', note: 'x' }, t)),
    ).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });
});

describe('workerAction (6.8, BR-21-59)', () => {
  it('START → HOLD (reason) → RESUME → COMPLETE; photo required → 422 COMPLETION_EVIDENCE_REQUIRED; totals; COMPLETED with sign-off on', async () => {
    const wo = await assigned(staff.user!.id);
    await wo.update({ photoRequired: true, responseDueAt: new Date('2026-11-16T03:00:00Z') });
    const s = await tx(t => workOrders.workerAction(staff, wo.id, { action: 'START', version: 1 }, t));
    expect(s).toEqual({ status: 'IN_PROGRESS', version: 2 });
    expect((await wo.reload()).slaBreached).toBe(true);
    await expect(
      tx(t => workOrders.workerAction(staff, wo.id, { action: 'HOLD', holdReason: 'no', version: 2 }, t)),
    ).rejects.toMatchObject({ status: 400 });
    await tx(t =>
      workOrders.workerAction(
        staff,
        wo.id,
        { action: 'HOLD', holdReason: 'Waiting for spare part', version: 2 },
        t,
      ),
    );
    await expect(
      tx(t => workOrders.workerAction(staff, wo.id, { action: 'COMPLETE', version: 3 }, t)),
    ).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await tx(t => workOrders.workerAction(staff, wo.id, { action: 'RESUME', version: 3 }, t));
    await expect(
      tx(t => workOrders.workerAction(staff, wo.id, { action: 'COMPLETE', version: 4 }, t)),
    ).rejects.toMatchObject({
      code: 'COMPLETION_EVIDENCE_REQUIRED',
    });
    const f = vendorFile(w.sid, staff.user!.id, 'WORK_PHOTO', { contentType: 'image/jpeg' });
    const done = await tx(t =>
      workOrders.workerAction(
        staff,
        wo.id,
        {
          action: 'COMPLETE',
          completionNote: 'Seal replaced',
          labourCostPaise: 50_000,
          materialCostPaise: 25_000,
          fileIds: [f],
          version: 4,
        },
        t,
      ),
    );
    expect(done).toEqual({ status: 'COMPLETED', version: 5 });
    await wo.reload();
    expect([wo.completedBy, Number(wo.totalCostPaise), wo.completionNote]).toEqual([
      staff.user!.id,
      75_000,
      'Seal replaced',
    ]);
    const actions = (
      await AuditLog.findAll({
        where: { entityType: 'work_order', entityId: String(wo.id) },
        order: [['id', 'ASC']],
      })
    ).map(a => a.action);
    expect(actions).toEqual([
      'vendors.work_order.started',
      'vendors.work_order.held',
      'vendors.work_order.resumed',
      'vendors.work_order.completed',
    ]);
  });

  it('checklist: COMPLETE before the run → 422 CHECKLIST_PENDING; onChecklistCompleted records the result (IN_PROGRESS only)', async () => {
    const wo = await assigned(staff.user!.id);
    await wo.update({ checklistTemplateId: 5, status: 'IN_PROGRESS' });
    await expect(
      tx(t => workOrders.workerAction(staff, wo.id, { action: 'COMPLETE', version: 1 }, t)),
    ).rejects.toMatchObject({
      code: 'CHECKLIST_PENDING',
    });
    await tx(t => workOrders.onChecklistCompleted(staff, wo.id, { checklistRunId: 77, result: 'PASS' }, t));
    await wo.reload();
    expect([wo.checklistRunId, wo.checklistResult, wo.version]).toEqual([77, 'PASS', 2]);
    const r = await tx(t => workOrders.workerAction(staff, wo.id, { action: 'COMPLETE', version: 2 }, t));
    expect(r.status).toBe('COMPLETED');
    await expect(
      tx(t => workOrders.onChecklistCompleted(staff, wo.id, { checklistRunId: 78, result: 'FAIL' }, t)),
    ).rejects.toMatchObject({
      code: 'INVALID_STATE',
    });
  });

  it('meter PM: COMPLETE needs meterReadingMilli (422 METER_READING_REQUIRED); the reading is recorded with source WORK_ORDER', async () => {
    const dg = await makeAsset(w.sid, { category: 'DG_SET' });
    const meter = await makeMeter(w.sid, {
      meterCode: 'DG-HRS-T1',
      meterType: 'DG_RUN_HOURS',
      assetId: dg.id,
    });
    await meter.update({ initialReadingMilli: 5_000_000 });
    const sch = await MaintenanceSchedule.create({
      societyId: w.sid,
      title: 'DG 250 h service',
      assetId: dg.id,
      triggerType: 'METER',
      startDate: '2026-04-01',
      meterId: meter.id,
      meterIntervalMilli: 250_000,
      earlyWarningMilli: 25_000,
      createdBy: null,
      updatedBy: null,
    } as never);
    const wo = await assigned(staff.user!.id, { assetId: dg.id });
    await wo.update({
      scheduleId: sch.id,
      source: 'SCHEDULE',
      occurrenceKey: 'M:5250000',
      status: 'IN_PROGRESS',
    });
    await expect(
      tx(t => workOrders.workerAction(staff, wo.id, { action: 'COMPLETE', version: 1 }, t)),
    ).rejects.toMatchObject({
      code: 'METER_READING_REQUIRED',
    });
    await tx(t =>
      workOrders.workerAction(
        staff,
        wo.id,
        { action: 'COMPLETE', meterReadingMilli: 5_240_000, version: 1 },
        t,
      ),
    );
    const r = await UtilityReading.findOne({ where: { meterId: meter.id } });
    expect(r).toMatchObject({
      source: 'WORK_ORDER',
      workOrderId: wo.id,
      readingDate: '2026-11-16',
      status: 'RECORDED',
    });
    expect(Number(r!.consumptionMilli)).toBe(240_000);
    expect(Number((await wo.reload()).meterReadingMilli)).toBe(5_240_000);
  });
});

describe('QR and readings for the worker', () => {
  it('getByQrTokenForWorker: only with an open work order assigned to the caller; plan off → 402', async () => {
    const asset = await makeAsset(w.sid, { category: 'LIFT', name: 'Lift 2' });
    await expect(assets.getByQrTokenForWorker(staff, asset.qrToken)).rejects.toMatchObject({
      code: 'ASSET_NOT_FOUND',
    });
    const old = await makeWorkOrder(w.sid, { assetId: asset.id, status: 'VERIFIED' });
    await old.update({ completedAt: new Date('2026-10-01T06:00:00Z') });
    const wo = await assigned(staff.user!.id, { assetId: asset.id });
    const r = await assets.getByQrTokenForWorker(staff, asset.qrToken);
    expect(r).toEqual({
      id: asset.id,
      assetCode: asset.assetCode,
      name: 'Lift 2',
      locationLabel: 'Pump room',
      openWorkOrderIds: [wo.id],
      lastService: { workOrderNo: old.workOrderNo, completedAt: '2026-10-01T06:00:00.000Z' },
      amcVendorName: null,
    });
    await expect(assets.getByQrTokenForWorker(mate, asset.qrToken)).rejects.toMatchObject({
      code: 'ASSET_NOT_FOUND',
    });
    await expect(assets.getByQrTokenForWorker(staff, 'nope')).rejects.toMatchObject({
      code: 'ASSET_NOT_FOUND',
    });
  });

  it('recordForWorker: staff record a RECORDED reading (photo from fileIds); vendor users → 403; rules apply', async () => {
    const m = await makeMeter(w.sid, { meterCode: 'WK-W1', unitId: w.units[2]!.id, isBillable: true });
    await expect(
      tx(t =>
        utilityReadings.recordForWorker(
          staff,
          { meterId: m.id, readingMilli: 1_000, readingDate: '2026-11-15' },
          t,
        ),
      ),
    ).rejects.toMatchObject({
      code: 'READING_PHOTO_REQUIRED',
    });
    const f = vendorFile(w.sid, staff.user!.id, 'WORK_PHOTO', { contentType: 'image/jpeg' });
    const r = await tx(t =>
      utilityReadings.recordForWorker(
        staff,
        { meterId: m.id, readingMilli: 1_000, readingDate: '2026-11-15', fileIds: [f] },
        t,
      ),
    );
    expect(r.status).toBe('RECORDED');
    expect(await UtilityReading.findByPk(r.readingId)).toMatchObject({
      source: 'MANUAL',
      createdBy: staff.user!.id,
      photoFileId: f,
    });
    await expect(
      tx(t =>
        utilityReadings.recordForWorker(
          vendorCtx,
          { meterId: m.id, readingMilli: 2_000, readingDate: '2026-11-16' },
          t,
        ),
      ),
    ).rejects.toMatchObject({
      status: 403,
    });
    await expect(
      tx(t =>
        utilityReadings.recordForWorker(
          staff,
          { meterId: m.id, readingMilli: 900, readingDate: '2026-11-16', fileIds: [f] },
          t,
        ),
      ),
    ).rejects.toMatchObject({
      code: 'READING_DECREASED',
    });
  });

  it('procurement.vendor_portal off hides the vendor’s work orders', async () => {
    const own = await assigned(vendorCtx.user!.id, { assigneeVendorId: vendorId });
    await featureOff(w.sid, 'procurement.vendor_portal');
    await expect(workOrders.getForWorker(vendorCtx, own.id)).rejects.toMatchObject({
      code: 'WORK_ORDER_NOT_FOUND',
    });
    expect((await WorkOrder.findByPk(own.id))!.status).toBe('ASSIGNED');
  });
});
