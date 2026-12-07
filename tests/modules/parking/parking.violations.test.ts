import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AuditLog,
  InboxItem,
  LocationNode,
  Notification,
  ParkingViolation,
  Society,
  SlotAllotment,
  closeDb,
  sequelize,
} from '../../../src/models';
import { advance, setNow } from '../../../src/lib/clock';
import { resetRateLimits } from '../../../src/middlewares/rateLimit.middleware';
import { flushAcl } from '../../../src/modules/access-control/access-control.cache';
import { parkingPortCalls, parkingPorts, setParkingPorts } from '../../../src/modules/parking/parking.ports';
import { wireDocumentsPorts } from '../../../src/modules/documents/documents.wire';
import { parkingHooks, vehicles } from '../../../src/modules/parking/parking.public';
import { runViolationEscalation } from '../../../src/modules/parking/parking.violations.jobs';
import { gatePortCalls } from '../../../src/modules/gate/gate.ports';
import { idem, lifecycleColumns } from '../../helpers/access';
import { events } from '../../helpers/auth';
import { notifiedUsers } from '../../helpers/gate';
import { featureOff } from '../../helpers/society-setup';
import { parkingFile, resetParking } from '../../helpers/parking';
import { part3World, vehicleRow, type Part3World } from './parking.violations.world';

afterAll(closeDb);

const REPORTER_KEYS = ['reporter', 'reportedByUserId', 'reporterUnitId', 'reporterName'];
const noReporter = (o: unknown) => {
  const s = JSON.stringify(o);
  for (const k of REPORTER_KEYS) expect(s, `${k} leaked`).not.toContain(`"${k}"`);
};

let w: Part3World;
let other: Part3World;
beforeAll(async () => {
  await resetParking();
  w = await part3World('PREMIUM');
  other = await part3World('PREMIUM');
  // module 23 is built: fines create a real rule violation (FK fk_pv_rule_violation); the call is still recorded for T19-27
  wireDocumentsPorts();
  const real = parkingPorts().ruleViolations.create;
  setParkingPorts({
    ruleViolations: {
      create: async (ctx, input, t) => {
        parkingPortCalls.push({ fn: 'ruleViolations.create', input, t });
        return real(ctx, input, t);
      },
    },
  });
  setNow('2026-11-16T04:30:00Z');
}, 240_000);
/** Ages a violation (the admin session would idle out if the clock moved 30 minutes). */
const age = (id: number, minutes: number) =>
  sequelize.query(
    `UPDATE parking_violations SET createdAt = createdAt - INTERVAL ${minutes} MINUTE WHERE id = ${Number(id)}`,
  );
beforeEach(async () => {
  setNow('2026-11-16T04:30:00Z');
  parkingPortCalls.length = 0;
  events.length = 0;
  await resetRateLimits();
});

/** A resident report from A-101 (owner 1) with one photo. */
const residentReport = (body: Record<string, unknown>, who = 0) =>
  w.owners[who]!.c(
    'post',
    '/me/parking/violations',
    {
      unitId: w.units[who]!.id,
      photoFileIds: [parkingFile(w.sid, w.owners[who]!.userId)],
      ...body,
    },
    { headers: idem() },
  );
const adminReport = (body: Record<string, unknown>) =>
  w.c(
    'post',
    '/parking/violations',
    { photoFileIds: [parkingFile(w.sid, w.adminId)], ...body },
    { headers: idem() },
  );

describe('8.22 resident report, BR-19-41 matching, BR-19-44 privacy, BR-19-42 merge', () => {
  it('T19-22: a registered car is matched; the offender flat is told without reporter fields; the reporter sees updates', async () => {
    const r = await residentReport({
      violationType: 'WRONG_SLOT',
      regNo: 'mh-12 ab 1234',
      slotId: w.slots['B1-001']!.id,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      status: 'OWNER_NOTIFIED',
      offenderUnitLabel: w.units[1]!.label,
      merged: false,
      version: 1,
    });
    expect(r.body.data.violationNo).toMatch(/^PVL\//);
    const row = (await ParkingViolation.findByPk(r.body.data.id))!;
    expect(row).toMatchObject({
      source: 'RESIDENT',
      regNo: 'MH12AB1234',
      regNoDisplay: 'mh-12 ab 1234',
      vehicleId: w.carA102.id,
      offenderUnitId: w.units[1]!.id,
      reportedByUserId: w.owners[0]!.userId,
      reporterUnitId: w.units[0]!.id,
    });
    expect(parkingPortCalls.some(c => c.fn === 'files.link')).toBe(true);
    // unit room payload carries no reporter fields
    const unitEvt = events.find(
      e => e.room === `unit:${w.units[1]!.id}` && e.event === 'parking.violation.reported',
    );
    expect(unitEvt?.payload).toEqual({
      id: row.id,
      violationNo: row.violationNo,
      regNo: 'MH12AB1234',
      slotCode: 'B1-001',
      violationType: 'WRONG_SLOT',
    });
    expect(
      events.some(e => e.room === `society:${w.sid}:gate` && e.event === 'parking.violation.created'),
    ).toBe(true);
    // the offender flat (owner 2 and the tenant of A-102) got the owner notice
    const told = await notifiedUsers('parking.violation_owner');
    expect(told).toEqual(expect.arrayContaining([w.owners[1]!.userId, w.tenantA102.userId]));
    expect(told).not.toContain(w.owners[0]!.userId);
    // offender view: no reporter anywhere
    const mine = await w.owners[1]!.c('get', '/me/parking/violations');
    expect(mine.status).toBe(200);
    const against = mine.body.data.againstMyUnits.find((x: { id: number }) => x.id === row.id);
    expect(against).toMatchObject({
      violationNo: row.violationNo,
      slotCode: 'B1-001',
      status: 'OWNER_NOTIFIED',
    });
    expect(against.photoUrl).toContain('/dev/files/');
    noReporter(mine.body.data.againstMyUnits);
    // reporter view: own report without the reporter block
    const rep = await w.owners[0]!.c('get', '/me/parking/violations');
    const own = rep.body.data.reportedByMe.find((x: { id: number }) => x.id === row.id);
    expect(own).toMatchObject({ violationNo: row.violationNo, status: 'OWNER_NOTIFIED' });
    expect(own.reporter).toBeUndefined();
    // offender acknowledges ("Moving now"); the reporter gets the update; the reporter confirms resolved
    const ack = await w.owners[1]!.c('post', `/me/parking/violations/${row.id}/acknowledge`, { version: 1 });
    expect(ack.status, JSON.stringify(ack.body)).toBe(200);
    expect(ack.body.data.status).toBe('ACKNOWLEDGED');
    noReporter(ack.body.data);
    expect(await notifiedUsers('parking.violation_update')).toContain(w.owners[0]!.userId);
    const notMine = await w.owners[2]!.c('post', `/me/parking/violations/${row.id}/resolve`, { version: 2 });
    expect([notMine.status, notMine.body.code]).toEqual([404, 'VIOLATION_NOT_FOUND']);
    const done = await w.owners[0]!.c('post', `/me/parking/violations/${row.id}/resolve`, { version: 2 });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.data).toMatchObject({ status: 'RESOLVED', isConfirmed: true });
    // admin sees the reporter
    const adm = await w.c('get', `/parking/violations/${row.id}`);
    expect(adm.status).toBe(200);
    expect(adm.body.data.reporter).toEqual({
      name: 'Owner 1',
      unitLabel: w.units[0]!.label,
      source: 'RESIDENT',
    });
    expect(adm.body.data.photos).toHaveLength(1);
    expect(adm.body.data.timeline.map((x: { label: string }) => x.label)).toEqual([
      'Reported',
      'Owner is moving the vehicle',
      'Resolved',
    ]);
  });

  it('T19-23: a second report of the same plate and slot within 30 minutes merges (200 merged, one owner notice)', async () => {
    const first = await adminReport({
      violationType: 'DOUBLE_PARKING',
      regNo: 'MH12AB1234',
      slotId: w.slots['B1-002']!.id,
    });
    expect(first.status).toBe(201);
    const ownerNotices = (await notifiedUsers('parking.violation_owner')).length;
    advance(10 * 60_000);
    const again = await residentReport({
      violationType: 'DOUBLE_PARKING',
      regNo: 'MH 12 AB 1234',
      slotId: w.slots['B1-002']!.id,
    });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body.data).toMatchObject({
      id: first.body.data.id,
      merged: true,
      violationNo: first.body.data.violationNo,
    });
    const row = (await ParkingViolation.findByPk(first.body.data.id))!;
    expect(row.duplicateCount).toBe(1);
    expect(row.photoFileIds).toHaveLength(2);
    expect((await notifiedUsers('parking.violation_owner')).length).toBe(ownerNotices);
    expect(
      await AuditLog.count({ where: { action: 'parking.violation.merged', entityId: String(row.id) } }),
    ).toBe(1);
    // after 30 minutes a new violation is created
    await age(first.body.data.id, 31);
    const later = await adminReport({
      violationType: 'DOUBLE_PARKING',
      regNo: 'MH12AB1234',
      slotId: w.slots['B1-002']!.id,
    });
    expect(later.status).toBe(201);
    expect(later.body.data.id).not.toBe(first.body.data.id);
  });

  it('BR-19-43 self report, BR-19-40 photos / place / plate, a guest plate matches the host flat, an unknown plate is OPEN', async () => {
    const self = await residentReport(
      { violationType: 'WRONG_SLOT', regNo: 'MH12AB1234', slotId: w.slots['B1-003']!.id },
      1,
    );
    expect([self.status, self.body.code]).toEqual([422, 'VIOLATION_SELF_REPORT']);
    const noPhoto = await w.c(
      'post',
      '/parking/violations',
      { violationType: 'OTHER', locationText: 'Ramp' },
      { headers: idem() },
    );
    expect([noPhoto.status, noPhoto.body.code]).toEqual([422, 'VIOLATION_PHOTO_REQUIRED']);
    const noPlace = await adminReport({ violationType: 'OTHER', locationText: 'ab' });
    expect([noPlace.status, noPlace.body.code]).toEqual([422, 'VIOLATION_PLACE_REQUIRED']);
    const badPlate = await adminReport({
      violationType: 'OTHER',
      regNo: 'MH12AB12345',
      locationText: 'Ramp',
    });
    expect([badPlate.status, badPlate.body.code]).toEqual([422, 'VEHICLE_NUMBER_INVALID']);
    const foreignSlot = await adminReport({ violationType: 'OTHER', slotId: other.slots['B1-001']!.id });
    expect([foreignSlot.status, foreignSlot.body.code]).toEqual([404, 'SLOT_NOT_FOUND']);
    const sixPhotos = await w.c(
      'post',
      '/parking/violations',
      { violationType: 'OTHER', locationText: 'Ramp', photoFileIds: [1, 2, 3, 4, 5, 6] },
      { headers: idem() },
    );
    expect(sixPhotos.status).toBe(400);
    const notMine = await w.c(
      'post',
      '/parking/violations',
      {
        violationType: 'OTHER',
        locationText: 'Ramp',
        photoFileIds: [parkingFile(w.sid, w.owners[0]!.userId)],
      },
      { headers: idem() },
    );
    expect([notMine.status, notMine.body.code]).toEqual([422, 'FILE_NOT_LINKABLE']);
    const unknown = await adminReport({
      violationType: 'NO_PARKING_ZONE',
      regNo: 'KA01MN4321',
      locationNodeId: w.basementNodeId,
    });
    expect(unknown.status).toBe(201);
    expect(unknown.body.data).toMatchObject({ status: 'OPEN', offenderUnitLabel: null });
    const unreadable = await adminReport({ violationType: 'NO_PARKING_ZONE', locationText: 'Near the ramp' });
    expect(unreadable.body.data.status).toBe('OPEN');
    expect(events.some(e => e.event === 'parking.violation.reported')).toBe(false);
  });
});

describe('8.14 identify, resolve, dismiss; 8.15 fine; T19-37', () => {
  it('BR-19-47 identify sets the plate and notifies the owner; T19-27 fine once through module 23; maker-checker', async () => {
    const r = await adminReport({ violationType: 'NO_PARKING_ZONE', locationText: 'Visitor lane' });
    const id = r.body.data.id;
    const stale = await w.c('post', `/parking/violations/${id}/identify`, {
      version: 9,
      regNo: 'MH12AB1234',
    });
    expect([stale.status, stale.body.code]).toEqual([409, 'STALE_VERSION']);
    const idf = await w.c('post', `/parking/violations/${id}/identify`, { version: 1, regNo: 'MH12AB1234' });
    expect(idf.status, JSON.stringify(idf.body)).toBe(200);
    expect(idf.body.data).toMatchObject({ status: 'OWNER_NOTIFIED', offenderUnit: { id: w.units[1]!.id } });
    const again = await w.c('post', `/parking/violations/${id}/identify`, {
      version: 2,
      regNo: 'MH12AB1234',
    });
    expect([again.status, again.body.code]).toEqual([409, 'INVALID_STATE']);
    const notYet = await w.c(
      'post',
      `/parking/violations/${id}/fine`,
      { version: 2, description: 'Parked in the lane' },
      { headers: idem() },
    );
    expect([notYet.status, notYet.body.code]).toEqual([422, 'VIOLATION_NOT_FINEABLE']);
    const res = await w.c('post', `/parking/violations/${id}/resolve`, {
      version: 2,
      resolutionNote: 'Moved',
    });
    expect(res.body.data).toMatchObject({ status: 'RESOLVED', isConfirmed: true });
    // the chairman reported it: maker-checker
    const self = await w.c(
      'post',
      `/parking/violations/${id}/fine`,
      { version: 3, description: 'Parked in the lane' },
      { headers: idem() },
    );
    expect([self.status, self.body.code]).toEqual([409, 'MAKER_CHECKER_VIOLATION']);
    // T19-27 with a violation recorded by the guard
    const g = await w.guard(
      'post',
      '/gate/parking/violations',
      {
        violationType: 'WRONG_SLOT',
        regNo: 'MH12AB1234',
        slotId: w.slots['B1-003']!.id,
        photoFileIds: [parkingFile(w.sid, w.guardId)],
      },
      { headers: idem() },
    );
    expect(g.status, JSON.stringify(g.body)).toBe(201);
    const gid = g.body.data.id;
    const gres = await w.guard('post', `/gate/parking/violations/${gid}/resolve`, { version: 1 });
    expect(gres.status, JSON.stringify(gres.body)).toBe(200);
    expect(gres.body.data).toMatchObject({ status: 'RESOLVED', isConfirmed: true });
    const low = await w.c(
      'post',
      `/parking/violations/${gid}/fine`,
      { version: 2, finePaise: 99, description: 'Wrong slot again' },
      { headers: idem() },
    );
    expect([low.status, low.body.code]).toEqual([422, 'FINE_AMOUNT_INVALID']);
    const fine = await w.c(
      'post',
      `/parking/violations/${gid}/fine`,
      { version: 2, description: 'Wrong slot again' },
      { headers: idem() },
    );
    expect(fine.status, JSON.stringify(fine.body)).toBe(200);
    expect(fine.body.data).toMatchObject({ id: gid, finePaise: 50000, version: 3 });
    const calls = parkingPortCalls.filter(c => c.fn === 'ruleViolations.create');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.input).toMatchObject({
      unitId: w.units[1]!.id,
      ruleKey: 'PARKING',
      finePaise: 50000,
      refType: 'parking_violation',
      refId: gid,
    });
    expect(calls[0]!.t).toBeTruthy();
    expect(fine.body.data.ruleViolationId).toBe((await ParkingViolation.findByPk(gid))!.ruleViolationId);
    const twice = await w.c(
      'post',
      `/parking/violations/${gid}/fine`,
      { version: 3, description: 'Wrong slot again' },
      { headers: idem() },
    );
    expect([twice.status, twice.body.code]).toEqual([422, 'VIOLATION_NOT_FINEABLE']);
  });

  it('dismiss needs a reason; T19-37 resolving a DISMISSED violation is INVALID_STATE; fine of a dismissed one is not fineable', async () => {
    const r = await adminReport({ violationType: 'OTHER', locationText: 'Garden path' });
    const id = r.body.data.id;
    const noReason = await w.c('post', `/parking/violations/${id}/dismiss`, { version: 1 });
    expect([noReason.status, noReason.body.code]).toEqual([422, 'REASON_REQUIRED']);
    const d = await w.c('post', `/parking/violations/${id}/dismiss`, {
      version: 1,
      reason: 'Photo shows a society vehicle',
    });
    expect(d.body.data).toMatchObject({ status: 'DISMISSED', isConfirmed: false });
    const res = await w.c('post', `/parking/violations/${id}/resolve`, { version: 2 });
    expect([res.status, res.body.code]).toEqual([409, 'INVALID_STATE']);
    const f = await w.c(
      'post',
      `/parking/violations/${id}/fine`,
      { version: 2, description: 'Should not work' },
      { headers: idem() },
    );
    expect([f.status, f.body.code]).toEqual([422, 'VIOLATION_NOT_FINEABLE']);
  });

  it('admin list filters (default non-final, status, fined, regNo) with pagination; detail of another society is 404', async () => {
    const all = await w.c('get', '/parking/violations', undefined, {
      query: { status: 'RESOLVED,DISMISSED', limit: '50' },
    });
    expect(all.status).toBe(200);
    expect(all.body.pagination).toMatchObject({ page: 1, limit: 50 });
    expect(all.body.data.every((v: { status: string }) => ['RESOLVED', 'DISMISSED'].includes(v.status))).toBe(
      true,
    );
    const fined = await w.c('get', '/parking/violations', undefined, {
      query: { status: 'RESOLVED', fined: 'true' },
    });
    expect(fined.body.data.length).toBe(1);
    expect(fined.body.data[0].reporter.source).toBe('GUARD');
    const open = await w.c('get', '/parking/violations');
    expect(
      open.body.data.every((v: { status: string }) => !['RESOLVED', 'DISMISSED'].includes(v.status)),
    ).toBe(true);
    const byPlate = await w.c('get', '/parking/violations', undefined, {
      query: { regNo: 'ka01mn', status: 'OPEN' },
    });
    expect(byPlate.body.data.map((v: { regNo: string }) => v.regNo)).toEqual(['KA01MN4321']);
    const bad = await w.c('get', '/parking/violations', undefined, {
      query: { from: '2025-01-01', to: '2026-11-16' },
    });
    expect(bad.status).toBe(400);
    const theirs = await other.c(
      'post',
      '/parking/violations',
      {
        violationType: 'OTHER',
        locationText: 'Their ramp',
        photoFileIds: [parkingFile(other.sid, other.adminId)],
      },
      { headers: idem() },
    );
    expect(theirs.status).toBe(201);
    const tid = theirs.body.data.id;
    for (const [m, path, body] of [
      ['get', `/parking/violations/${tid}`, undefined],
      ['post', `/parking/violations/${tid}/identify`, { version: 1, regNo: 'MH12AB1234' }],
      ['post', `/parking/violations/${tid}/resolve`, { version: 1 }],
      ['post', `/parking/violations/${tid}/dismiss`, { version: 1, reason: 'Not ours at all' }],
    ] as const) {
      const x = await w.c(m, path, body);
      expect([x.status, x.body.code], path).toEqual([404, 'VIOLATION_NOT_FOUND']);
    }
    const xf = await w.c(
      'post',
      `/parking/violations/${tid}/fine`,
      { version: 1, description: 'Not ours' },
      { headers: idem() },
    );
    expect([xf.status, xf.body.code]).toEqual([404, 'VIOLATION_NOT_FOUND']);
    const xg = await w.guard('post', `/gate/parking/violations/${tid}/resolve`, { version: 1 });
    expect([xg.status, xg.body.code]).toEqual([404, 'VIOLATION_NOT_FOUND']);
    const xa = await w.owners[0]!.c('post', `/me/parking/violations/${tid}/acknowledge`, { version: 1 });
    expect([xa.status, xa.body.code]).toEqual([404, 'VIOLATION_NOT_FOUND']);
    const xr = await w.owners[0]!.c('post', `/me/parking/violations/${tid}/resolve`, { version: 1 });
    expect([xr.status, xr.body.code]).toEqual([404, 'VIOLATION_NOT_FOUND']);
    expect((await w.c('get', '/parking/violations/abc')).status).toBe(400);
  });
});

describe('BR-19-46 escalation, BR-19-49 repeat offenders, BR-19-51 unknown vehicles', () => {
  it('escalation job: once, after the setting; guards and editors told', async () => {
    setParkingPorts({ gate: { onDutyUserIds: async () => [w.guardId] } });
    const r = await adminReport({ violationType: 'OTHER', locationText: 'Escalation lane' });
    const id = r.body.data.id;
    await age(id, 29);
    await runViolationEscalation();
    expect((await ParkingViolation.findByPk(id))!.status).toBe('OPEN');
    await age(id, 2);
    const out = await runViolationEscalation();
    expect(out.escalated).toBeGreaterThanOrEqual(1);
    const row = (await ParkingViolation.findByPk(id))!;
    expect(row.status).toBe('ESCALATED');
    expect(row.escalatedAt).toBeTruthy();
    const told = await notifiedUsers('parking.violation_escalated');
    expect(told).toEqual(expect.arrayContaining([w.guardId, w.adminId]));
    await runViolationEscalation();
    expect(
      await AuditLog.count({ where: { action: 'parking.violation.escalated', entityId: String(id) } }),
    ).toBe(1);
    // ESCALATED keeps escalatedAt when identified
    const idf = await w.c('post', `/parking/violations/${id}/identify`, {
      version: row.version,
      regNo: 'MH12AB1234',
    });
    expect(idf.body.data).toMatchObject({ status: 'OWNER_NOTIFIED' });
    expect(idf.body.data.escalatedAt).toBe(row.escalatedAt!.toISOString());
    setParkingPorts({ gate: { onDutyUserIds: async () => [] } });
  });

  it('BR-19-49 warning once per window at the threshold; offenders list (Premium)', async () => {
    const car = await vehicleRow(w.sid, w.units[2]!.id, 'MH12ZZ0003');
    for (let i = 0; i < 4; i++) {
      const r = await adminReport({
        violationType: 'WRONG_SLOT',
        regNo: car.regNo,
        locationText: `Spot number ${i}`,
      });
      const res = await w.c('post', `/parking/violations/${r.body.data.id}/resolve`, { version: 1 });
      expect(res.status).toBe(200);
    }
    const rows = await ParkingViolation.findAll({ where: { offenderUnitId: w.units[2]!.id } });
    expect(rows.filter(r => r.warningSentAt).length).toBe(1);
    expect(await notifiedUsers('parking.repeat_offender_warning')).toContain(w.owners[2]!.userId);
    expect(
      await AuditLog.count({
        where: { action: 'parking.violation.warning_sent', entityId: rows.map(r => String(r.id)) },
      }),
    ).toBe(1);
    const off = await w.c('get', '/parking/violations/offenders', undefined, { query: { minCount: '3' } });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    const row = off.body.data.find((x: { unitId: number }) => x.unitId === w.units[2]!.id);
    expect(row).toMatchObject({ unitLabel: w.units[2]!.label, confirmedCount: 4, finedCount: 0 });
    expect(row.warningSentAt).toBeTruthy();
    expect(
      (await w.c('get', '/parking/violations/offenders', undefined, { query: { windowDays: '3' } })).status,
    ).toBe(400);
  });

  it('module 17 wiring: POST /gate/vehicles/unknown with photos creates a SYSTEM violation; without photos only notifies', async () => {
    gatePortCalls.length = 0;
    const photo = parkingFile(w.sid, w.guardId);
    const r = await w.guard('post', '/gate/vehicles/unknown', {
      vehicleNumber: 'KA 01 MN 9876',
      fileIds: [photo],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const v = await ParkingViolation.findOne({ where: { societyId: w.sid, regNo: 'KA01MN9876' } });
    expect(v).toMatchObject({
      source: 'SYSTEM',
      violationType: 'UNREGISTERED_VEHICLE',
      status: 'OPEN',
      reportedByUserId: null,
    });
    expect(v!.photoFileIds).toEqual([photo]);
    const n = await ParkingViolation.count({ where: { societyId: w.sid } });
    const bare = await w.guard('post', '/gate/vehicles/unknown', { vehicleNumber: 'KA01MN5555' });
    expect(bare.status).toBe(200);
    expect(await ParkingViolation.count({ where: { societyId: w.sid } })).toBe(n);
    // `parking.unknown_vehicle` is IN_APP only: module 16 writes no delivery row for it in tests (no inbox rows either), so only the absence of a violation is asserted
    // a bad photo id: module 17 still answers 200 and nothing of parking is written (savepoint)
    const bad = await w.guard('post', '/gate/vehicles/unknown', {
      vehicleNumber: 'KA01MN7777',
      fileIds: [999_999],
    });
    expect(bad.status).toBe(200);
    expect(await ParkingViolation.count({ where: { societyId: w.sid, regNo: 'KA01MN7777' } })).toBe(0);
    // without the Premium feature the hook does nothing
    await featureOff(other.sid, 'parking.unknown_vehicle_alert');
    const r2 = await sequelize.transaction(t =>
      parkingHooks.onUnknownVehicle(
        other.guardCtx,
        { regNo: 'KA01MN1111', visitorEntryId: null, photoFileIds: [parkingFile(other.sid, other.guardId)] },
        t,
      ),
    );
    expect(r2).toEqual({ violationId: null });
  });
});

describe('permissions, plans and society state', () => {
  it('T19-33 a guard calling the admin POST is 403; a resident cannot list admin violations', async () => {
    const g = await w.guard(
      'post',
      '/parking/violations',
      { violationType: 'OTHER', locationText: 'Ramp', photoFileIds: [] },
      { headers: idem() },
    );
    expect([g.status, g.body.code]).toEqual([403, 'PERMISSION_DENIED']);
    const res = await w.owners[0]!.c('get', '/parking/violations');
    expect(res.status).toBe(403);
  });

  it('Standard plan: resident reports and offenders are 402; BLOCKING by an admin is allowed on Standard', async () => {
    const s = await part3World('STANDARD');
    const me = await s.owners[0]!.c('get', '/me/parking/violations');
    expect([me.status, me.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
    const off = await s.c('get', '/parking/violations/offenders');
    expect([off.status, off.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
    const b = await s.c(
      'post',
      '/parking/violations',
      { violationType: 'BLOCKING', locationText: 'Gate lane', photoFileIds: [parkingFile(s.sid, s.adminId)] },
      { headers: idem() },
    );
    expect(b.status).toBe(201);
  });

  it('BR-19-48 blocking alert: offender and guards told at once; 3 per hour; T19-38 suspended: BLOCKING 201, WRONG_SLOT 423', async () => {
    setParkingPorts({ gate: { onDutyUserIds: async () => [w.guardId] } });
    const first = await residentReport({
      violationType: 'BLOCKING',
      regNo: 'MH12AB1234',
      locationText: 'Behind my car near pillar 4',
    });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const told = await notifiedUsers('parking.blocking_alert');
    expect(told).toEqual(expect.arrayContaining([w.owners[1]!.userId, w.guardId]));
    expect(told).not.toContain(w.owners[0]!.userId);
    await Society.update(lifecycleColumns('SUSPENDED') as never, { where: { id: w.sid } });
    await flushAcl();
    try {
      const blocking = await residentReport({
        violationType: 'BLOCKING',
        regNo: 'MH12AB0001',
        locationText: 'Behind my car near pillar 5',
      });
      expect(blocking.status, JSON.stringify(blocking.body)).toBe(201);
      const wrong = await residentReport({
        violationType: 'WRONG_SLOT',
        regNo: 'MH12AB0002',
        locationText: 'Pillar 6 area',
      });
      expect([wrong.status, wrong.body.code]).toEqual([423, 'SOCIETY_SUSPENDED']);
      const admin = await adminReport({ violationType: 'OTHER', locationText: 'Ramp area' });
      expect([admin.status, admin.body.code]).toEqual([423, 'SOCIETY_SUSPENDED']);
    } finally {
      await Society.update(lifecycleColumns('ACTIVE') as never, { where: { id: w.sid } });
      await flushAcl();
    }
    const third = await residentReport({
      violationType: 'BLOCKING',
      regNo: 'MH12AB0003',
      locationText: 'Behind my car near pillar 7',
    });
    expect(third.status).toBe(201);
    const fourth = await residentReport({
      violationType: 'BLOCKING',
      regNo: 'MH12AB0004',
      locationText: 'Behind my car near pillar 8',
    });
    expect([fourth.status, fourth.body.code]).toEqual([429, 'RATE_LIMITED']);
    setParkingPorts({ gate: { onDutyUserIds: async () => [] } });
  });

  it('T19-36 idempotency: the same key replays the violation; a different body is IDEMPOTENCY_KEY_REUSED', async () => {
    const key = idem();
    const body = {
      violationType: 'OTHER',
      locationText: 'Idem lane',
      photoFileIds: [parkingFile(w.sid, w.adminId)],
    };
    const a = await w.c('post', '/parking/violations', body, { headers: key });
    const b = await w.c('post', '/parking/violations', body, { headers: key });
    expect(a.status).toBe(201);
    expect(b.body.data.id).toBe(a.body.data.id);
    const c = await w.c(
      'post',
      '/parking/violations',
      { ...body, locationText: 'Other lane' },
      { headers: key },
    );
    expect([c.status, c.body.code]).toEqual([409, 'IDEMPOTENCY_KEY_REUSED']);
  });
});

/** Users told `templateKey` about one violation (module 16 delivery rows and inbox rows). */
const toldAbout = async (templateKey: string, id: number): Promise<number[]> => {
  const where = { templateKey, sourceType: 'parking_violation', sourceId: id };
  const [a, b] = await Promise.all([
    InboxItem.findAll({ where, attributes: ['userId'] }),
    Notification.findAll({ where, attributes: ['userId'] }),
  ]);
  return [...new Set([...a.map(x => x.userId), ...b.map(x => x.userId)].filter((x): x is number => !!x))];
};

describe('gap fixes: step-up, guards, locations, escalation reporter, rate limits', () => {
  it('§8.15 step-up: /fine without a recent sign-in is 401 REAUTH_REQUIRED (nothing sent to module 23)', async () => {
    // the route refuses before the service runs, so any violation of the society will do
    const g = await adminReport({ violationType: 'OTHER', locationText: 'Step-up lane' });
    expect(g.status, JSON.stringify(g.body)).toBe(201);
    advance(6 * 60_000);
    try {
      const r = await w.c(
        'post',
        `/parking/violations/${g.body.data.id}/fine`,
        { version: 1, description: 'Wrong slot again' },
        { headers: idem() },
      );
      expect([r.status, r.body.code]).toEqual([401, 'REAUTH_REQUIRED']);
      expect(parkingPortCalls.some(c => c.fn === 'ruleViolations.create')).toBe(false);
    } finally {
      setNow('2026-11-16T04:30:00Z');
    }
  });

  it('BR-19-41 a violation with no plate tells the on-duty guards (parking.violation_unidentified)', async () => {
    setParkingPorts({ gate: { onDutyUserIds: async () => [w.guardId] } });
    try {
      const r = await adminReport({ violationType: 'OTHER', locationText: 'Unreadable lane' });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(r.body.data.status).toBe('OPEN');
      expect(await toldAbout('parking.violation_unidentified', r.body.data.id)).toEqual([w.guardId]);
      const inbox = await InboxItem.findOne({
        where: { templateKey: 'parking.violation_unidentified', sourceId: r.body.data.id, userId: w.guardId },
      });
      expect(inbox!.body).toBe(
        'A vehicle at Unreadable lane could not be matched to a flat. Please check it.',
      );
      // a matched plate is not "unidentified"
      const m = await adminReport({
        violationType: 'OTHER',
        regNo: 'MH12AB1234',
        locationText: 'Known lane',
      });
      expect(await toldAbout('parking.violation_unidentified', m.body.data.id)).toEqual([]);
    } finally {
      setParkingPorts({ gate: { onDutyUserIds: async () => [] } });
    }
  });

  it('§8.14 locationNodeId of another society or an inactive node → 404 LOCATION_NOT_FOUND', async () => {
    const theirs = await adminReport({ violationType: 'OTHER', locationNodeId: other.basementNodeId });
    expect([theirs.status, theirs.body.code]).toEqual([404, 'LOCATION_NOT_FOUND']);
    const n = (await LocationNode.findByPk(w.basementNodeId))!;
    const was = n.status;
    await LocationNode.update({ status: 'ARCHIVED' } as never, { where: { id: n.id } });
    try {
      const inactive = await residentReport({ violationType: 'OTHER', locationNodeId: n.id });
      expect([inactive.status, inactive.body.code]).toEqual([404, 'LOCATION_NOT_FOUND']);
    } finally {
      await LocationNode.update({ status: was } as never, { where: { id: n.id } });
    }
    const ok = await adminReport({ violationType: 'OTHER', locationNodeId: w.basementNodeId });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
  });

  it('§10 the escalation job tells the reporter (parking.violation_update)', async () => {
    const r = await residentReport({ violationType: 'OTHER', locationText: 'Reporter lane' }, 2);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    await age(r.body.data.id, 31);
    await runViolationEscalation();
    expect((await ParkingViolation.findByPk(r.body.data.id))!.status).toBe('ESCALATED');
    expect(await toldAbout('parking.violation_update', r.body.data.id)).toEqual([w.owners[2]!.userId]);
  });

  it('§13 resident reports: more than 20 a day → 429 RATE_LIMITED', async () => {
    for (let i = 0; i < 20; i++) {
      const r = await residentReport({ violationType: 'OTHER', locationText: `Daily lane ${i}` }, 1);
      expect(r.status, JSON.stringify(r.body)).toBe(201);
    }
    const over = await residentReport({ violationType: 'OTHER', locationText: 'Daily lane 21' }, 1);
    expect([over.status, over.body.code]).toEqual([429, 'RATE_LIMITED']);
  });

  it('§2.2 the service vehicles.lookup checks parking.guard_vehicle_lookup itself (402 when off)', async () => {
    expect((await vehicles.lookup(w.sid, 'MH12AB1234')).kind).toBe('RESIDENT');
    const s = await part3World('PREMIUM');
    await featureOff(s.sid, 'parking.guard_vehicle_lookup');
    await expect(vehicles.lookup(s.sid, 'MH12AB1234')).rejects.toMatchObject({
      status: 402,
      code: 'FEATURE_NOT_IN_PLAN',
    });
  });
});

describe('deviation (README): GET /gate/parking/violations and "my slot" reports', () => {
  it('guards list the society open violations from any device, minimal fields, no reporter; residents are 403', async () => {
    const mine = await residentReport({ violationType: 'OTHER', locationText: 'Gate list lane' });
    expect(mine.status).toBe(201);
    const theirs = await other.c(
      'post',
      '/parking/violations',
      {
        violationType: 'OTHER',
        locationText: 'Their lane',
        photoFileIds: [parkingFile(other.sid, other.adminId)],
      },
      { headers: idem() },
    );
    expect(theirs.status).toBe(201);
    const r = await w.guard('get', '/gate/parking/violations', undefined, { query: { limit: '100' } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const ids = r.body.data.map((x: { id: number }) => x.id);
    expect(ids).toContain(mine.body.data.id);
    expect(ids).not.toContain(theirs.body.data.id);
    expect(r.body.data.every((x: { status: string }) => !['RESOLVED', 'DISMISSED'].includes(x.status))).toBe(
      true,
    );
    const item = r.body.data.find((x: { id: number }) => x.id === mine.body.data.id);
    expect(Object.keys(item).sort()).toEqual(
      [
        'createdAt',
        'escalatedAt',
        'id',
        'location',
        'locationText',
        'offenderUnitLabel',
        'regNo',
        'regNoDisplay',
        'slotCode',
        'status',
        'version',
        'violationNo',
        'violationType',
      ].sort(),
    );
    noReporter(r.body.data);
    expect(JSON.stringify(r.body.data)).not.toMatch(/photo|note|fine/i);
    expect(r.body.pagination).toMatchObject({ page: 1, limit: 100 });
    const typed = await w.guard('get', '/gate/parking/violations', undefined, {
      query: { violationType: 'BLOCKING' },
    });
    expect(typed.body.data.every((x: { violationType: string }) => x.violationType === 'BLOCKING')).toBe(
      true,
    );
    expect((await w.guard('get', '/gate/parking/violations', undefined, { query: { x: '1' } })).status).toBe(
      400,
    );
    expect((await w.owners[0]!.c('get', '/gate/parking/violations')).status).toBe(403);
    const s = await part3World('STANDARD');
    const off = await s.guard('get', '/gate/parking/violations');
    expect(off.status).toBe(200); // parking.parking_fines is Standard
  });

  it('BR-19-42 a resident reports "my slot" with the slotId from /me/parking; a second report merges', async () => {
    const slot = w.slots['B1-003']!;
    await SlotAllotment.create({
      societyId: w.sid,
      slotId: slot.id,
      unitId: w.units[2]!.id,
      tenure: 'SOCIETY_ALLOTTED',
      status: 'ACTIVE',
      fromDate: '2026-11-16',
      chargeMode: 'NONE',
      createdBy: null,
      updatedBy: null,
    } as never);
    const me = await w.owners[2]!.c('get', '/me/parking');
    expect(me.status, JSON.stringify(me.body)).toBe(200);
    const s0 = me.body.data.units[0].slots.find((x: { slotCode: string }) => x.slotCode === 'B1-003');
    expect(s0.slotId).toBe(slot.id);
    const a = await residentReport(
      { violationType: 'WRONG_SLOT', regNo: 'KA05ZZ0042', slotId: s0.slotId },
      2,
    );
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    const b = await residentReport(
      { violationType: 'WRONG_SLOT', regNo: 'KA 05 ZZ 0042', slotId: s0.slotId },
      2,
    );
    expect(b.status, JSON.stringify(b.body)).toBe(200);
    expect(b.body.data).toMatchObject({ id: a.body.data.id, merged: true });
  });
});
