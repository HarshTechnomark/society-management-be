import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  Asset,
  AuditLog,
  InboxItem,
  MaintenanceSchedule,
  Notification,
  UtilityReading,
  Vendor,
  WorkOrder,
  closeDb,
  sequelize,
} from '../../../src/models';
import { settings } from '../../../src/modules/society-setup/society-setup.public';
import { drainQueues, registerProcessor } from '../../../src/lib/queue';
import { JOBS, VENDORS_QUEUE } from '../../../src/modules/vendors/vendors.constants';
import { runWorkOrderOverdue } from '../../../src/modules/vendors/vendors.workorders.service';
import { runPmGenerate } from '../../../src/modules/vendors/vendors.workorders.jobs';
import { societyCtx } from '../../../src/modules/vendors/vendors.shared';
import { idem } from '../../helpers/access';
import { makeStaff } from '../../helpers/staff';
import {
  makeAsset,
  makeContract,
  makeMeter,
  makeReading,
  makeVendor,
  makeWorkOrder,
  resetVendors,
  vendorFile,
  vendorsWorld,
  type VendorsWorld,
} from '../../helpers/vendors';

afterAll(closeDb);

const notified = async (templateKey: string): Promise<number[]> => {
  const [a, b] = await Promise.all([
    InboxItem.findAll({ where: { templateKey }, attributes: ['userId'] }),
    Notification.findAll({ where: { templateKey }, attributes: ['userId'] }),
  ]);
  return [...new Set([...a, ...b].map(x => x.userId).filter((x): x is number => !!x))];
};
const audits = (action: string) => AuditLog.count({ where: { action } });
const DUE = '2026-11-20T12:30:00.000Z';

describe('module 21 work orders (part 21.4, 8.7, BR-21-57 … 59)', () => {
  let w: VendorsWorld;
  beforeEach(async () => {
    await resetVendors();
    w = await vendorsWorld();
  });
  const fm = () => w.facilityManager.c;
  const create = (body: Record<string, unknown>) =>
    fm()(
      'post',
      '/work-orders',
      { title: 'Lift 2 stopped', workType: 'CORRECTIVE', dueAt: DUE, ...body },
      { headers: idem() },
    );
  const act = (id: number, body: Record<string, unknown>) => fm()('post', `/work-orders/${id}/status`, body);

  it('8.7.2 create: target, staff assignee, gapless number, notification; BREAKDOWN moves the asset', async () => {
    expect((await create({})).body.code).toBe('WORK_TARGET_REQUIRED');
    expect((await create({ assetId: null, locationNodeId: null, unitId: null })).body.code).toBe(
      'WORK_TARGET_REQUIRED',
    );
    expect((await create({ unitId: w.units[0]!.id, dueAt: '2026-11-01T00:00:00.000Z' })).status).toBe(400);
    const { staff } = await makeStaff(w.sid, { name: 'Imran Shaikh', userId: w.committee.userId });
    const lift = await makeAsset(w.sid, { category: 'LIFT', name: 'Lift 2' });
    const r = await create({
      assetId: lift.id,
      workType: 'BREAKDOWN',
      assigneeType: 'STAFF',
      assigneeStaffId: staff.id,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toEqual({
      id: expect.any(Number),
      workOrderNo: 'WO/2026-27/000001',
      status: 'ASSIGNED',
      source: 'ADHOC',
      assetId: lift.id,
      priority: 'P1',
      dueAt: DUE,
      responseDueAt: null,
      assignee: { type: 'STAFF', name: 'Imran Shaikh' },
      version: 1,
    });
    expect((await Asset.findByPk(lift.id))!.status).toBe('BREAKDOWN');
    expect(await notified('vendors.work_order_assigned')).toEqual([w.committee.userId]);
    expect(await audits('vendors.work_order.created')).toBe(1);
    expect(await audits('vendors.work_order.assigned')).toBe(1);
    // the screen sends the targets it did not pick as null
    const second = await create({ assetId: null, locationNodeId: null, unitId: w.units[0]!.id });
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    expect(second.body.data).toMatchObject({
      workOrderNo: 'WO/2026-27/000002',
      status: 'OPEN',
      assignee: null,
      priority: 'P3',
    });
    const retired = await makeAsset(w.sid, { status: 'RETIRED' });
    expect((await create({ assetId: retired.id })).body.code).toBe('ASSET_NOT_ACTIVE');
    const inactive = await makeStaff(w.sid, { status: 'SUSPENDED' as never });
    const bad = await create({
      unitId: w.units[0]!.id,
      assigneeType: 'STAFF',
      assigneeStaffId: inactive.staff.id,
    });
    expect(bad.body.code).toBe('ASSIGNEE_NOT_ELIGIBLE');
  });

  it('BR-21-58 vendor SLA from the contract; reassign and unassign notify both users', async () => {
    const vendor = await makeVendor(w.sid, { portalUserId: w.accountant.userId, portalStatus: 'ENABLED' });
    const contract = await makeContract(w.sid, vendor.id);
    await contract.update({ slaResponseHours: 4 });
    const r = await create({
      unitId: w.units[0]!.id,
      assigneeType: 'VENDOR',
      assigneeVendorId: vendor.id,
      vendorContractId: contract.id,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data.responseDueAt).toBe('2026-11-16T08:30:00.000Z');
    const id = r.body.data.id;
    expect((await WorkOrder.findByPk(id))!.assigneeUserId).toBe(w.accountant.userId);
    const { staff } = await makeStaff(w.sid, { name: 'Imran', userId: w.committee.userId });
    const re = await fm()('post', `/work-orders/${id}/assign`, {
      assigneeType: 'STAFF',
      assigneeStaffId: staff.id,
      version: 1,
    });
    expect(re.status, JSON.stringify(re.body)).toBe(200);
    expect(re.body.data).toMatchObject({
      status: 'ASSIGNED',
      assignee: { type: 'STAFF', id: staff.id },
      responseDueAt: null,
      version: 2,
    });
    expect(await notified('vendors.work_order_unassigned')).toEqual([w.accountant.userId]);
    const un = await fm()('post', `/work-orders/${id}/assign`, { assigneeType: 'UNASSIGNED', version: 2 });
    expect(un.body.data).toMatchObject({ status: 'OPEN', assignee: null, version: 3 });
    const again = await fm()('post', `/work-orders/${id}/assign`, { assigneeType: 'UNASSIGNED', version: 3 });
    expect(again.body.code).toBe('INVALID_STATE');
  });

  it('T21-25 / T21-26 / T21-37 lifecycle: evidence, maker-checker, verify side effects (BR-21-14, 48, 49)', async () => {
    const vendor = await makeVendor(w.sid);
    const lift = await makeAsset(w.sid, { category: 'LIFT' });
    const r = await create({
      assetId: lift.id,
      workType: 'BREAKDOWN',
      assigneeType: 'VENDOR',
      assigneeVendorId: vendor.id,
    });
    const id = r.body.data.id;
    const early = await w.c('post', `/work-orders/${id}/verify`, { decision: 'APPROVE', version: 1 });
    expect(early.body.code).toBe('INVALID_STATE');
    expect((await act(id, { action: 'HOLD', holdReason: 'Waiting', version: 1 })).body.code).toBe(
      'INVALID_STATE',
    );
    const started = await act(id, { action: 'START', version: 1 });
    expect(started.status, JSON.stringify(started.body)).toBe(200);
    expect(started.body.data).toMatchObject({
      status: 'IN_PROGRESS',
      completedAt: null,
      slaBreached: false,
      version: 2,
    });
    expect(started.body.data.startedAt).toBeTruthy();
    expect(
      (await act(id, { action: 'HOLD', holdReason: 'Waiting for spare part', version: 2 })).body.data.status,
    ).toBe('ON_HOLD');
    expect((await act(id, { action: 'RESUME', version: 3 })).body.data.status).toBe('IN_PROGRESS');
    const noPhoto = await act(id, { action: 'COMPLETE', version: 4 });
    expect(noPhoto.status).toBe(422);
    expect(noPhoto.body.code).toBe('COMPLETION_EVIDENCE_REQUIRED');
    const photo = vendorFile(w.sid, w.facilityManager.userId, 'WORK_PHOTO', { contentType: 'image/jpeg' });
    await Asset.update({ breakdownSince: new Date('2026-11-16T03:30:00Z') }, { where: { id: lift.id } });
    const done = await act(id, {
      action: 'COMPLETE',
      completionNote: 'Replaced the door sensor',
      labourCostPaise: 150_000,
      materialCostPaise: 250_000,
      fileIds: [photo],
      version: 4,
    });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.data.status).toBe('COMPLETED');
    const completedNotify = await notified('vendors.work_order_completed');
    expect(completedNotify).not.toContain(w.facilityManager.userId);
    expect(completedNotify).toContain(w.adminId);
    const self = await fm()('post', `/work-orders/${id}/verify`, { decision: 'APPROVE', version: 5 });
    expect(self.status).toBe(409);
    expect(self.body.code).toBe('MAKER_CHECKER_VIOLATION');
    const ok = await w.c('post', `/work-orders/${id}/verify`, {
      decision: 'APPROVE',
      rating: 4,
      signOffNote: 'Good work',
      version: 5,
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data).toMatchObject({
      status: 'VERIFIED',
      rating: 4,
      totalCostPaise: 400_000,
      downtimeMinutes: 60,
      verifiedBy: { id: w.adminId },
      completedBy: { id: w.facilityManager.userId },
      photos: [{ id: photo }],
    });
    expect(ok.body.data.timeline.map((x: { action: string }) => x.action)).toEqual([
      'created',
      'assigned',
      'started',
      'held',
      'resumed',
      'completed',
      'verified',
    ]);
    const a = (await Asset.findByPk(lift.id))!;
    expect(a).toMatchObject({ status: 'ACTIVE', totalDowntimeMinutes: 60 });
    expect(Number(a.costToDatePaise)).toBe(400_000);
    expect((await Vendor.findByPk(vendor.id))!.get({ plain: true })).toMatchObject({
      ratingAvg: '4.0000',
      ratingCount: 1,
    });
    expect((await fm()('patch', `/work-orders/${id}`, { title: 'Late edit', version: 6 })).body.code).toBe(
      'INVALID_STATE',
    );
  });

  it('8.7.6 reopen (limit 5) and sign-off off: COMPLETE runs the VERIFIED effects at once', async () => {
    const { staff } = await makeStaff(w.sid, { userId: w.committee.userId });
    const wo = await makeWorkOrder(w.sid, { status: 'COMPLETED' });
    await wo.update({
      assigneeType: 'STAFF',
      assigneeStaffId: staff.id,
      assigneeUserId: w.committee.userId,
      completedBy: w.facilityManager.userId,
    });
    const re = await w.c('post', `/work-orders/${wo.id}/verify`, {
      decision: 'REOPEN',
      signOffNote: 'Still leaking at the joint',
      version: wo.version,
    });
    expect(re.status, JSON.stringify(re.body)).toBe(200);
    expect(re.body.data).toMatchObject({ status: 'IN_PROGRESS', reopenCount: 1, completedAt: null });
    expect(await notified('vendors.work_order_reopened')).toEqual([w.committee.userId]);
    await WorkOrder.update({ status: 'COMPLETED', reopenCount: 5 }, { where: { id: wo.id } });
    const limit = await w.c('post', `/work-orders/${wo.id}/verify`, {
      decision: 'REOPEN',
      signOffNote: 'Still leaking at the joint',
      version: wo.version + 1,
    });
    expect(limit.body.code).toBe('REOPEN_LIMIT_REACHED');

    const sys = await societyCtx(w.sid);
    await sequelize.transaction(t =>
      settings.set(sys, w.sid, 'vendors.workOrderSignOffRequired', false as never, t),
    );
    const other = await create({ unitId: w.units[0]!.id, photoRequired: false });
    const id = other.body.data.id;
    await fm()('post', `/work-orders/${id}/assign`, {
      assigneeType: 'STAFF',
      assigneeStaffId: staff.id,
      version: 1,
    });
    await act(id, { action: 'START', version: 2 });
    const done = await act(id, { action: 'COMPLETE', version: 3 });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.data.status).toBe('VERIFIED');
    expect(await audits('vendors.work_order.verified')).toBe(1);
  });

  it('BR-21-56 meter schedule: reading required at completion, recorded as WORK_ORDER, service meter moved on verify', async () => {
    const dg = await makeAsset(w.sid, { category: 'DG_SET' });
    const meter = await makeMeter(w.sid, { meterType: 'DG_RUN_HOURS', assetId: dg.id });
    const s = await MaintenanceSchedule.create({
      societyId: w.sid,
      title: 'DG 250 h',
      assetId: dg.id,
      triggerType: 'METER',
      startDate: '2026-04-01',
      meterId: meter.id,
      meterIntervalMilli: 250_000,
      createdBy: null,
      updatedBy: null,
    } as never);
    const wo = await makeWorkOrder(w.sid, { assetId: dg.id, status: 'IN_PROGRESS' });
    await wo.update({
      source: 'SCHEDULE',
      scheduleId: s.id,
      occurrenceKey: 'M:250000',
      photoRequired: false,
    });
    const d = await fm()('get', `/work-orders/${wo.id}`);
    expect(d.body.data).toMatchObject({
      meterReadingRequired: true,
      schedule: { id: s.id, title: 'DG 250 h', triggerType: 'METER' },
    });
    const v = (await WorkOrder.findByPk(wo.id))!.version;
    expect((await act(wo.id, { action: 'COMPLETE', version: v })).body.code).toBe('METER_READING_REQUIRED');
    const done = await act(wo.id, { action: 'COMPLETE', meterReadingMilli: 260_000, version: v });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    const reading = await UtilityReading.findOne({ where: { meterId: meter.id } });
    expect(reading).toMatchObject({
      source: 'WORK_ORDER',
      workOrderId: wo.id,
      readingDate: '2026-11-16',
      status: 'RECORDED',
    });
    expect(Number(reading!.readingMilli)).toBe(260_000);
    const ok = await w.c('post', `/work-orders/${wo.id}/verify`, { decision: 'APPROVE', version: v + 1 });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const after = (await MaintenanceSchedule.findByPk(s.id))!;
    expect(Number(after.lastServiceMeterMilli)).toBe(260_000);
    expect(after.lastCompletedOn).toBe('2026-11-16');
  });

  it('meter completion reading goes through insertReading (HIGH flag) and queues vendors:pm-generate with meterIds after commit', async () => {
    const seen: unknown[] = [];
    registerProcessor(VENDORS_QUEUE, JOBS.pmGenerate, async d => void seen.push(d));
    try {
      const dg = await makeAsset(w.sid, { category: 'DG_SET' });
      const meter = await makeMeter(w.sid, { meterType: 'DG_RUN_HOURS', assetId: dg.id });
      let prev: number | null = null;
      for (const [i, day] of ['2026-08-15', '2026-09-15', '2026-10-15'].entries()) {
        const r = await makeReading(w.sid, meter.id, {
          readingDate: day,
          readingMilli: (i + 1) * 10_000,
          consumptionMilli: 10_000,
          status: 'APPROVED',
          previousReadingId: prev,
        });
        prev = r.id;
      }
      const s = await MaintenanceSchedule.create({
        societyId: w.sid,
        title: 'DG 250 h',
        assetId: dg.id,
        triggerType: 'METER',
        startDate: '2026-04-01',
        meterId: meter.id,
        meterIntervalMilli: 250_000,
        createdBy: null,
        updatedBy: null,
      } as never);
      const wo = await makeWorkOrder(w.sid, { assetId: dg.id, status: 'IN_PROGRESS' });
      await wo.update({
        source: 'SCHEDULE',
        scheduleId: s.id,
        occurrenceKey: 'M:250000',
        photoRequired: false,
      });
      const v = (await WorkOrder.findByPk(wo.id))!.version;
      // previous 30,000 → 25,000 is lower: 422 READING_DECREASED on the work order field, nothing written
      const low = await act(wo.id, { action: 'COMPLETE', meterReadingMilli: 25_000, version: v });
      expect([low.status, low.body.code]).toEqual([422, 'READING_DECREASED']);
      expect(low.body.errors?.[0]?.field).toBe('meterReadingMilli');
      await drainQueues();
      expect(seen).toEqual([]);
      const done = await act(wo.id, { action: 'COMPLETE', meterReadingMilli: 130_000, version: v });
      expect(done.status, JSON.stringify(done.body)).toBe(200);
      const reading = await UtilityReading.findOne({ where: { meterId: meter.id, source: 'WORK_ORDER' } });
      expect(reading).toMatchObject({
        workOrderId: wo.id,
        readingDate: '2026-11-16',
        status: 'RECORDED',
        flag: 'HIGH',
        previousReadingId: prev,
      });
      expect(Number(reading!.consumptionMilli)).toBe(100_000);
      expect(Number((await meter.reload()).lastReadingMilli)).toBe(130_000);
      await drainQueues();
      expect(seen).toEqual([expect.objectContaining({ societyId: w.sid, meterIds: [meter.id] })]);
    } finally {
      registerProcessor(VENDORS_QUEUE, JOBS.pmGenerate, d => runPmGenerate(d));
    }
  });

  it('8.7.3 patch, 8.7.7 cancel, 8.7.1 list filters and the overdue job', async () => {
    const r = await create({ unitId: w.units[0]!.id, priority: 'P2' });
    const id = r.body.data.id;
    const p = await fm()('patch', `/work-orders/${id}`, {
      labourCostPaise: 10_000,
      otherCostPaise: 500,
      version: 1,
    });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.data).toMatchObject({ totalCostPaise: 10_500, unit: { id: w.units[0]!.id }, version: 2 });
    const late = await makeWorkOrder(w.sid, {
      title: 'Overdue pump',
      dueAt: new Date('2026-11-15T10:00:00Z'),
    });
    await makeWorkOrder(w.sid, {
      title: 'Done pump',
      status: 'VERIFIED',
      dueAt: new Date('2026-11-15T10:00:00Z'),
    });
    const q = (query: Record<string, string>) =>
      fm()('get', '/work-orders', undefined, { query }).then(x =>
        x.body.data.map((i: { title: string }) => i.title),
      );
    expect(await q({ overdue: 'true' })).toEqual(['Overdue pump']);
    expect(await q({ status: 'OPEN,VERIFIED', sortBy: 'priority' })).toEqual([
      'Lift 2 stopped',
      'Overdue pump',
      'Done pump',
    ]);
    expect(await q({ q: 'Lift' })).toEqual(['Lift 2 stopped']);
    expect(await q({ from: '2026-11-20', to: '2026-11-20' })).toEqual(['Lift 2 stopped']);
    const list = await fm()('get', '/work-orders', undefined, { query: { overdue: 'true' } });
    expect(list.body.data[0]).toEqual({
      id: late.id,
      workOrderNo: late.workOrderNo,
      title: 'Overdue pump',
      source: 'ADHOC',
      workType: 'CORRECTIVE',
      priority: 'P3',
      status: 'OPEN',
      isOverdue: true,
      dueAt: '2026-11-15T10:00:00.000Z',
      asset: null,
      locationLabel: null,
      assignee: null,
      slaBreached: false,
    });
    const ctx = await societyCtx(w.sid);
    expect((await runWorkOrderOverdue(ctx)).notified).toBe(1);
    expect((await runWorkOrderOverdue(ctx)).notified).toBe(0);
    expect(await notified('vendors.work_order_overdue')).toContain(w.facilityManager.userId);
    const c = await fm()('post', `/work-orders/${id}/cancel`, { reason: 'Raised by mistake', version: 2 });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    expect(c.body.data).toMatchObject({ status: 'CANCELLED', cancelReason: 'Raised by mistake' });
    expect(
      (await fm()('post', `/work-orders/${id}/cancel`, { reason: 'Raised by mistake', version: 3 })).body
        .code,
    ).toBe('INVALID_STATE');
  });

  it('T21-31 isolation and permissions', async () => {
    const other = await vendorsWorld();
    const foreign = await makeWorkOrder(other.sid);
    for (const [m, p, b] of [
      ['get', `/work-orders/${foreign.id}`, undefined],
      ['patch', `/work-orders/${foreign.id}`, { title: 'Mine now', version: 1 }],
      ['post', `/work-orders/${foreign.id}/assign`, { assigneeType: 'UNASSIGNED', version: 1 }],
      ['post', `/work-orders/${foreign.id}/status`, { action: 'START', version: 1 }],
      ['post', `/work-orders/${foreign.id}/verify`, { decision: 'APPROVE', version: 1 }],
      ['post', `/work-orders/${foreign.id}/cancel`, { reason: 'Not my society', version: 1 }],
    ] as const) {
      const r = await fm()(m, p, b);
      expect(r.status, `${m} ${p}`).toBe(404);
      expect(r.body.code).toBe('WORK_ORDER_NOT_FOUND');
    }
    const denied = await w.committee.c(
      'post',
      '/work-orders',
      { title: 'Nope', workType: 'OTHER', dueAt: DUE, unitId: w.units[0]!.id },
      { headers: idem() },
    );
    expect(denied.status).toBe(403);
  });
});
