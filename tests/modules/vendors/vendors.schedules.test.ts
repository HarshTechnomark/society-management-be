import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, MaintenanceSchedule, WorkOrder, closeDb } from '../../../src/models';
import {
  evaluateMeterSchedules,
  runPmGenerateForSociety,
} from '../../../src/modules/vendors/vendors.schedules.service';
import { runPmGenerate } from '../../../src/modules/vendors/vendors.workorders.jobs';
import { idem } from '../../helpers/access';
import { makeStaff } from '../../helpers/staff';
import {
  makeAsset,
  makeMeter,
  makeReading,
  makeVendor,
  resetVendors,
  vendorsWorld,
  type VendorsWorld,
} from '../../helpers/vendors';

afterAll(closeDb);

const audits = (action: string) => AuditLog.count({ where: { action } });

describe('module 21 maintenance schedules (part 21.4, 8.6, BR-21-53 … 55)', () => {
  let w: VendorsWorld;
  beforeEach(async () => {
    await resetVendors();
    w = await vendorsWorld();
  });
  const fm = () => w.facilityManager.c;
  const create = (body: Record<string, unknown>) =>
    fm()(
      'post',
      '/maintenance-schedules',
      {
        title: 'Monthly lift service',
        triggerType: 'CALENDAR',
        frequency: 'MONTHLY',
        dayOfMonth: 5,
        startDate: '2026-11-01',
        ...body,
      },
      { headers: idem() },
    );

  it('8.6.2 create: nextDueDate, preview, staff assignee; detail and list shapes', async () => {
    const lift = await makeAsset(w.sid, { category: 'LIFT', name: 'Lift 2' });
    const { staff } = await makeStaff(w.sid, { name: 'Imran Shaikh' });
    const r = await create({
      assetId: lift.id,
      assigneeType: 'STAFF',
      assigneeStaffId: staff.id,
      priority: 'P2',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      title: 'Monthly lift service',
      nextDueDate: '2026-12-05',
      version: 1,
    });
    expect(r.body.data.preview.slice(0, 3)).toEqual(['2026-12-05', '2027-01-05', '2027-02-05']);
    expect(r.body.data.preview).toHaveLength(12);
    const id = r.body.data.id;
    const list = await fm()('get', '/maintenance-schedules', undefined, {
      query: { assetId: String(lift.id) },
    });
    expect(list.body.data).toEqual([
      {
        id,
        title: 'Monthly lift service',
        asset: { id: lift.id, assetCode: lift.assetCode, name: 'Lift 2' },
        locationLabel: 'Pump room',
        workType: 'PREVENTIVE',
        triggerType: 'CALENDAR',
        frequency: 'MONTHLY',
        intervalCount: 1,
        nextDueDate: '2026-12-05',
        meter: null,
        assignee: { type: 'STAFF', id: staff.id, name: 'Imran Shaikh' },
        priority: 'P2',
        status: 'ACTIVE',
      },
    ]);
    const d = await fm()('get', `/maintenance-schedules/${id}`);
    expect(d.body.data).toMatchObject({
      id,
      startDate: '2026-11-01',
      dayOfMonth: 5,
      leadDays: 3,
      graceDays: 7,
      version: 1,
    });
    expect(d.body.data.preview).toHaveLength(12);
    const p = await fm()('get', `/maintenance-schedules/${id}/preview`);
    expect(p.body.data).toMatchObject({ meterTarget: null });
    expect(p.body.data.occurrences[0]).toBe('2026-12-05');
    expect(await audits('vendors.schedule.created')).toBe(1);
  });

  it('8.6.2 errors: target, recurrence, asset, start date, meter type, checklist template', async () => {
    const asset = await makeAsset(w.sid);
    const code = async (body: Record<string, unknown>) => {
      const r = await create(body);
      return `${r.status} ${r.body.code}`;
    };
    expect(await code({})).toBe('422 SCHEDULE_TARGET_REQUIRED');
    expect(await code({ assetId: asset.id, frequency: 'WEEKLY', dayOfMonth: null })).toBe(
      '422 INVALID_RECURRENCE',
    );
    expect(await code({ assetId: asset.id, frequency: 'DAILY' })).toBe('422 INVALID_RECURRENCE');
    expect(await code({ assetId: asset.id, startDate: '2025-01-01' })).toBe('400 VALIDATION_FAILED');
    const retired = await makeAsset(w.sid, { status: 'RETIRED' });
    expect(await code({ assetId: retired.id })).toBe('422 ASSET_NOT_ACTIVE');
    expect(await code({ assetId: 999999 })).toBe('404 ASSET_NOT_FOUND');
    const water = await makeMeter(w.sid, { meterType: 'WATER', assetId: asset.id });
    expect(
      await code({
        assetId: asset.id,
        triggerType: 'METER',
        frequency: null,
        dayOfMonth: null,
        meterId: water.id,
        meterIntervalMilli: 1000,
      }),
    ).toBe('422 METER_TYPE_MISMATCH');
    expect(await code({ assetId: asset.id, checklistTemplateId: 5 })).toBe(
      '404 CHECKLIST_TEMPLATE_NOT_FOUND',
    );
    const vendor = await makeVendor(w.sid, { status: 'SUSPENDED' });
    expect(await code({ assetId: asset.id, assigneeType: 'VENDOR', assigneeVendorId: vendor.id })).toBe(
      '422 ASSIGNEE_NOT_ELIGIBLE',
    );
  });

  it('T21-23 the generator run twice on the same day creates one work order per occurrence; nextDueDate moves once', async () => {
    const asset = await makeAsset(w.sid, { category: 'LIFT' });
    const r = await create({ assetId: asset.id, dayOfMonth: 18 });
    const id = r.body.data.id;
    expect(r.body.data.nextDueDate).toBe('2026-11-18');
    expect(await runPmGenerateForSociety(w.sid)).toHaveLength(1);
    expect(await runPmGenerate({})).toBe(0);
    const wos = await WorkOrder.findAll({ where: { scheduleId: id } });
    expect(wos).toHaveLength(1);
    expect(wos[0]).toMatchObject({
      source: 'SCHEDULE',
      occurrenceKey: 'D:2026-11-18',
      workOrderNo: 'WO/2026-27/000001',
      status: 'OPEN',
      createdBy: null,
      workType: 'PREVENTIVE',
    });
    expect(wos[0]!.dueAt.toISOString()).toBe('2026-11-18T18:29:59.000Z');
    const s = (await MaintenanceSchedule.findByPk(id))!;
    expect(s.nextDueDate).toBe('2026-12-18');
    expect(s.lastGeneratedKey).toBe('D:2026-11-18');
  });

  it('BR-21-54 occurrences past the grace days are missed (audited); only the latest due occurrence gets a work order', async () => {
    const asset = await makeAsset(w.sid);
    const r = await create({
      assetId: asset.id,
      frequency: 'DAILY',
      dayOfMonth: null,
      startDate: '2026-11-01',
    });
    const id = r.body.data.id;
    await MaintenanceSchedule.update({ nextDueDate: '2026-11-01' }, { where: { id } });
    await runPmGenerateForSociety(w.sid);
    const wos = await WorkOrder.findAll({ where: { scheduleId: id } });
    expect(wos.map(x => x.occurrenceKey)).toEqual(['D:2026-11-19']);
    expect(await audits('vendors.schedule.occurrence_missed')).toBe(18);
    expect((await MaintenanceSchedule.findByPk(id))!.nextDueDate).toBe('2026-11-20');
  });

  it('BR-21-54 an asset retired outside the module: occurrence skipped and the schedule archived', async () => {
    const asset = await makeAsset(w.sid);
    const r = await create({ assetId: asset.id, dayOfMonth: 17 });
    await asset.update({ status: 'RETIRED' });
    expect(await runPmGenerateForSociety(w.sid)).toEqual([]);
    expect((await MaintenanceSchedule.findByPk(r.body.data.id))!.status).toBe('ARCHIVED');
    expect(await audits('vendors.schedule.occurrence_missed')).toBe(1);
  });

  it('T21-24 meter trigger: reading 5,050,000 with target 5,070,000 and warning 20,000 creates M:5070000 once', async () => {
    const dg = await makeAsset(w.sid, { category: 'DG_SET', name: 'DG 250 kVA' });
    const meter = await makeMeter(w.sid, {
      meterType: 'DG_RUN_HOURS',
      assetId: dg.id,
      meterCode: 'DG-HRS-001',
    });
    const r = await create({
      title: 'DG 250 h service',
      assetId: dg.id,
      triggerType: 'METER',
      frequency: null,
      dayOfMonth: null,
      meterId: meter.id,
      meterIntervalMilli: 250_000,
      earlyWarningMilli: 20_000,
      lastServiceMeterMilli: 4_820_000,
      leadDays: 2,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({ nextDueDate: null, preview: [] });
    const id = r.body.data.id;
    await makeReading(w.sid, meter.id, { readingDate: '2026-11-15', readingMilli: 5_040_000 });
    expect((await evaluateMeterSchedules(w.sid, [meter.id])).created).toEqual([]);
    await makeReading(w.sid, meter.id, { readingDate: '2026-11-16', readingMilli: 5_050_000 });
    const p = await fm()('get', `/maintenance-schedules/${id}/preview`);
    expect(p.body.data.meterTarget).toEqual({
      targetMilli: 5_070_000,
      warnAtMilli: 5_050_000,
      lastReadingMilli: 5_050_000,
    });
    const first = await evaluateMeterSchedules(w.sid, [meter.id]);
    expect(first.created).toHaveLength(1);
    const wo = (await WorkOrder.findByPk(first.created[0]))!;
    expect(wo).toMatchObject({ occurrenceKey: 'M:5070000', source: 'SCHEDULE', scheduleId: id });
    expect(wo.dueAt.toISOString()).toBe('2026-11-18T18:29:59.000Z');
    await makeReading(w.sid, meter.id, { readingDate: '2026-11-17', readingMilli: 5_060_000 });
    expect((await evaluateMeterSchedules(w.sid, [meter.id])).created).toEqual([]);
    expect(await runPmGenerate({ societyId: w.sid, meterIds: [meter.id] })).toBe(0);
    expect(await WorkOrder.count({ where: { scheduleId: id } })).toBe(1);
  });

  it('8.6.3 pause, resume (recomputed from today, missed occurrences audited), archive; patch rules', async () => {
    const asset = await makeAsset(w.sid);
    const r = await create({ assetId: asset.id, frequency: 'WEEKLY', weekday: 3, dayOfMonth: null });
    const id = r.body.data.id;
    expect(r.body.data.nextDueDate).toBe('2026-11-18');
    const st = (body: Record<string, unknown>) => fm()('post', `/maintenance-schedules/${id}/status`, body);
    expect((await st({ status: 'PAUSED', version: 1 })).status).toBe(400);
    const paused = await st({ status: 'PAUSED', reason: 'Lift under overhaul', version: 1 });
    expect(paused.status, JSON.stringify(paused.body)).toBe(200);
    expect(paused.body.data).toMatchObject({
      status: 'PAUSED',
      statusReason: 'Lift under overhaul',
      version: 2,
    });
    await MaintenanceSchedule.update({ nextDueDate: '2026-10-28' }, { where: { id } });
    const resumed = await st({ status: 'ACTIVE', version: 2 });
    expect(resumed.body.data).toMatchObject({ status: 'ACTIVE', nextDueDate: '2026-11-18', version: 3 });
    expect(await audits('vendors.schedule.occurrence_missed')).toBe(1);
    const patched = await fm()('patch', `/maintenance-schedules/${id}`, { weekday: 5, version: 3 });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect(patched.body.data).toMatchObject({ weekday: 5, nextDueDate: '2026-11-20', version: 4 });
    const toMeter = await fm()('patch', `/maintenance-schedules/${id}`, { triggerType: 'METER', version: 4 });
    expect(toMeter.status).toBe(400);
    await st({ status: 'PAUSED', reason: 'Lift under overhaul', version: 4 });
    await asset.update({ status: 'RETIRED' });
    const blocked = await st({ status: 'ACTIVE', version: 5 });
    expect(blocked.status).toBe(422);
    expect(blocked.body.code).toBe('ASSET_NOT_ACTIVE');
    const arch = await st({ status: 'ARCHIVED', reason: 'Asset gone', version: 5 });
    expect(arch.body.data).toMatchObject({ status: 'ARCHIVED', nextDueDate: null });
    const late = await fm()('patch', `/maintenance-schedules/${id}`, { title: 'Again', version: 6 });
    expect(late.status).toBe(409);
    expect(late.body.code).toBe('INVALID_STATE');
    expect((await st({ status: 'ACTIVE', version: 6 })).body.code).toBe('INVALID_STATE');
  });

  it('T21-31 isolation: another society schedule is 404 SCHEDULE_NOT_FOUND', async () => {
    const other = await vendorsWorld();
    const asset = await makeAsset(other.sid);
    const s = await MaintenanceSchedule.create({
      societyId: other.sid,
      title: 'Foreign',
      assetId: asset.id,
      triggerType: 'CALENDAR',
      frequency: 'MONTHLY',
      dayOfMonth: 5,
      startDate: '2026-04-01',
      createdBy: null,
      updatedBy: null,
    } as never);
    for (const [m, p, b] of [
      ['get', `/maintenance-schedules/${s.id}`, undefined],
      ['get', `/maintenance-schedules/${s.id}/preview`, undefined],
      ['patch', `/maintenance-schedules/${s.id}`, { title: 'Mine', version: 1 }],
      [
        'post',
        `/maintenance-schedules/${s.id}/status`,
        { status: 'PAUSED', reason: 'Not mine at all', version: 1 },
      ],
    ] as const) {
      const r = await fm()(m, p, b);
      expect(r.status, `${m} ${p}`).toBe(404);
      expect(r.body.code).toBe('SCHEDULE_NOT_FOUND');
    }
  });
});
