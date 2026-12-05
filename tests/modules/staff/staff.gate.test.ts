import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, Society, StaffAttendance, closeDb } from '../../../src/models';
import { advance, now, setNow } from '../../../src/lib/clock';
import { resetRateLimits } from '../../../src/middlewares/rateLimit.middleware';
import { flushAcl } from '../../../src/modules/access-control/access-control.cache';
import { checkinCode, qrPayload } from '../../../src/modules/staff/staff.credentials';
import { setStaffPorts } from '../../../src/modules/staff/staff.ports';
import { idem, lifecycleColumns } from '../../helpers/access';
import { events } from '../../helpers/auth';
import { setSetting } from '../../helpers/committee';
import { ceid, notifiedUsers } from '../../helpers/gate';
import { featureOff } from '../../helpers/society-setup';
import {
  makeHelp,
  makeLink,
  makeShift,
  makeStaff,
  makeVerification,
  makeVisit,
  resetStaff,
  scount,
  staffGuard,
  staffWorld,
  type StaffWorld,
} from '../../helpers/staff';

afterAll(closeDb);

type Guard = Awaited<ReturnType<typeof staffGuard>>;

describe('20.4 guard console: lookup, search, inside, check-in code, entries', () => {
  let w: StaffWorld;
  let g: Guard;
  beforeEach(async () => {
    await resetStaff();
    await resetRateLimits();
    events.length = 0;
    w = await staffWorld('PREMIUM');
    g = await staffGuard(w);
  });
  const entry = (body: Record<string, unknown>) =>
    g.c('post', '/gate/staff/entries', { clientEventId: ceid(), method: 'GUARD_QR', ...body });

  it('lookup by QR and passcode gives the 8.23 card (masked phone, flats, today schedule); a bad code is 404 without detail', async () => {
    const { help, passcode } = await makeHelp(w.sid, { name: 'Sunita Pawar', mobile: '9820011221' });
    await makeLink(w.sid, help.id, w.units[0]!.id, w.adminId, { slot2From: '18:30', slot2To: '20:00' });
    await makeLink(w.sid, help.id, w.units[2]!.id, w.adminId, { slot1From: '10:00', slot1To: '11:00' });
    const byQr = await g.c('post', '/gate/staff/lookup', { qrPayload: qrPayload(w.sid, 'HELP', help.id, 1) });
    expect(byQr.status, JSON.stringify(byQr.body)).toBe(200);
    expect(byQr.body.data).toMatchObject({
      personType: 'HELP',
      personId: help.id,
      name: 'Sunita Pawar',
      label: 'COOK',
      mobile: '98XXXXX221',
      units: ['A-101', 'A-201'],
      todaySchedule: [
        { unitLabel: 'A-101', from: '07:30', to: '09:00' },
        { unitLabel: 'A-201', from: '10:00', to: '11:00' },
        { unitLabel: 'A-101', from: '18:30', to: '20:00' },
      ],
      insideNow: false,
      openVisitId: null,
      canEnter: true,
      blockReason: null,
      onAbsenceToday: false,
    });
    const byCode = await g.c('post', '/gate/staff/lookup', { passcode });
    expect(byCode.body.data.personId).toBe(help.id);
    // old QR version, both fields, neither field
    const old = await g.c('post', '/gate/staff/lookup', { qrPayload: qrPayload(w.sid, 'HELP', help.id, 2) });
    expect([old.status, old.body.code, old.body.errors]).toEqual([
      404,
      'CREDENTIAL_NOT_RECOGNISED',
      undefined,
    ]);
    expect((await g.c('post', '/gate/staff/lookup', { passcode, qrPayload: 'x' })).status).toBe(400);
    expect((await g.c('post', '/gate/staff/lookup', {})).status).toBe(400);
  });

  it('T20-23 a QR of another society is 404 CREDENTIAL_NOT_RECOGNISED; 10 failed lookups send one staff.credential_probe', async () => {
    const other = await staffWorld('PREMIUM');
    const { help } = await makeHelp(other.sid);
    const r = await g.c('post', '/gate/staff/lookup', {
      qrPayload: qrPayload(other.sid, 'HELP', help.id, 1),
    });
    expect([r.status, r.body.code]).toEqual([404, 'CREDENTIAL_NOT_RECOGNISED']);
    for (let i = 0; i < 10; i++) await g.c('post', '/gate/staff/lookup', { passcode: '599999' });
    const holders = await notifiedUsers('staff.credential_probe');
    expect(holders.length).toBeGreaterThan(0);
    expect(holders).toContain(w.adminId);
    const sent = (await notifiedUsers('staff.credential_probe')).length;
    await g.c('post', '/gate/staff/lookup', { passcode: '599998' });
    expect((await notifiedUsers('staff.credential_probe')).length).toBe(sent);
  });

  it('staff card: category label, today shifts, blocked reasons (blacklisted, not active, no flats, verification)', async () => {
    const { staff, passcode } = await makeStaff(w.sid, { name: 'Ramesh Yadav', category: 'PLUMBER' });
    await makeShift(w.sid, staff.id, '2026-11-16', { startTime: '09:00', endTime: '17:00' });
    const s = await g.c('post', '/gate/staff/lookup', { passcode });
    expect(s.body.data).toMatchObject({
      personType: 'STAFF',
      label: 'PLUMBER',
      units: [],
      todaySchedule: [{ unitLabel: null, from: '09:00', to: '17:00' }],
      canEnter: true,
    });
    const { help: noFlat, passcode: p2 } = await makeHelp(w.sid);
    expect((await g.c('post', '/gate/staff/lookup', { passcode: p2 })).body.data.blockReason).toBe(
      'NO_ACTIVE_UNITS',
    );
    // INACTIVE (all links ended, BR-20-19) is the no-flat case too
    await noFlat.update({ status: 'INACTIVE' });
    expect((await g.c('post', '/gate/staff/lookup', { passcode: p2 })).body.data.blockReason).toBe(
      'NO_ACTIVE_UNITS',
    );
    await noFlat.update({ status: 'SUSPENDED' });
    expect((await g.c('post', '/gate/staff/lookup', { passcode: p2 })).body.data.blockReason).toBe(
      'NOT_ACTIVE',
    );
    await noFlat.update({ status: 'BLACKLISTED' });
    expect((await g.c('post', '/gate/staff/lookup', { passcode: p2 })).body.data).toMatchObject({
      canEnter: false,
      blockReason: 'BLACKLISTED',
    });
    await setSetting(w.sid, 'staff.entryRequiresVerification', true);
    expect((await g.c('post', '/gate/staff/lookup', { passcode })).body.data.blockReason).toBe(
      'VERIFICATION_REQUIRED',
    );
  });

  it('search: name prefix or last 4 digits, personType filter, no EXITED or REJECTED, rate limited', async () => {
    await makeStaff(w.sid, { name: 'Sunil Guard', mobile: '9811112345', category: 'SECURITY_GUARD' });
    await makeStaff(w.sid, { name: 'Sunny Exited', status: 'EXITED' });
    await makeHelp(w.sid, { name: 'Sunita Pawar', mobile: '9822212345' });
    await makeHelp(w.sid, { name: 'Sundari Rejected', status: 'REJECTED' });
    const r = await g.c('get', '/gate/staff/search', undefined, { query: { q: 'sun' } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.items.map((x: any) => x.name)).toEqual(['Sunil Guard', 'Sunita Pawar']);
    const digits = await g.c('get', '/gate/staff/search', undefined, {
      query: { q: '2345', personType: 'HELP' },
    });
    expect(digits.body.data.items.map((x: any) => x.name)).toEqual(['Sunita Pawar']);
    expect(digits.body.data.items[0].mobile).toBe('98XXXXX345');
    expect((await g.c('get', '/gate/staff/search', undefined, { query: { q: 's' } })).status).toBe(400);
  });

  it('T20-15 IN of an ACTIVE help with 2 notifying links: visit, 2 units notified, realtime to both unit rooms; OUT closes it', async () => {
    const { help } = await makeHelp(w.sid, { name: 'Sunita Pawar' });
    const l1 = await makeLink(w.sid, help.id, w.units[0]!.id, w.adminId, { notifyOnExit: true });
    await makeLink(w.sid, help.id, w.units[2]!.id, w.adminId);
    await makeLink(w.sid, help.id, w.units[1]!.id, w.adminId, { notifyOnEntry: false });
    const r = await entry({
      personType: 'HELP',
      personId: help.id,
      direction: 'IN',
      locationNodeId: w.gateNodeId,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      personType: 'HELP',
      personId: help.id,
      direction: 'IN',
      outAt: null,
      isOfflineCapture: false,
      notifiedUnits: 2,
      replayed: false,
    });
    const entered = events.filter(e => e.event === 'staff.help.entered').map(e => e.room);
    expect(entered.sort()).toEqual([`unit:${w.units[0]!.id}`, `unit:${w.units[2]!.id}`].sort());
    expect(events.some(e => e.room === `society:${w.sid}:gate` && e.event === 'staff.inside.changed')).toBe(
      true,
    );
    const told = await notifiedUsers('staff.help_entered');
    expect(told.sort()).toEqual([w.owners[0]!.userId, w.owners[2]!.userId].sort());
    expect(await AuditLog.count({ where: { action: 'staff.attendance.entry_recorded' } })).toBe(1);
    const inside = await g.c('get', '/gate/staff/inside');
    expect(inside.body.data.help).toHaveLength(1);
    expect(inside.body.data.help[0]).toMatchObject({ personId: help.id, label: 'COOK', gate: 'Main gate' });
    expect(inside.body.data.help[0].units.sort()).toEqual(['A-101', 'A-102', 'A-201']);
    advance(10 * 60_000);
    const out = await entry({ personType: 'HELP', personId: help.id, direction: 'OUT' });
    expect([out.status, out.body.data?.notifiedUnits], JSON.stringify(out.body)).toEqual([201, 1]);
    expect(events.filter(e => e.event === 'staff.help.exited').map(e => e.room)).toEqual([
      `unit:${w.units[0]!.id}`,
    ]);
    expect(events.find(e => e.event === 'staff.help.exited')!.payload).toMatchObject({ linkId: l1.id });
    const again = await entry({ personType: 'HELP', personId: help.id, direction: 'OUT' });
    expect([again.status, again.body.code]).toEqual([409, 'NOT_INSIDE']);
  });

  it('T20-16 replay of a clientEventId returns 200 replayed and writes nothing; another person → 409 IDEMPOTENCY_KEY_REUSED', async () => {
    const { help } = await makeHelp(w.sid);
    await makeLink(w.sid, help.id, w.units[0]!.id, w.adminId);
    const { help: other } = await makeHelp(w.sid);
    await makeLink(w.sid, other.id, w.units[1]!.id, w.adminId);
    const id = ceid();
    const body = {
      clientEventId: id,
      personType: 'HELP',
      personId: help.id,
      method: 'GUARD_PASSCODE',
      direction: 'IN',
    };
    const a = await g.c('post', '/gate/staff/entries', body);
    const b = await g.c('post', '/gate/staff/entries', body);
    expect([a.status, b.status, b.body.data.replayed, b.body.data.visitId]).toEqual([
      201,
      200,
      true,
      a.body.data.visitId,
    ]);
    expect(await scount('staff_attendance', w.sid)).toBe(1);
    expect(await AuditLog.count({ where: { action: 'staff.attendance.entry_recorded' } })).toBe(1);
    const c = await g.c('post', '/gate/staff/entries', { ...body, personId: other.id });
    expect([c.status, c.body.code]).toEqual([409, 'IDEMPOTENCY_KEY_REUSED']);
    const d = await g.c('post', '/gate/staff/entries', { ...body, direction: 'OUT' });
    expect([d.status, d.body.code]).toEqual([409, 'IDEMPOTENCY_KEY_REUSED']);
  });

  it('T20-17 IN of a BLACKLISTED help: 422 PERSON_BLACKLISTED with the reason, no visit, audit blocked_attempt, alert sent', async () => {
    const { help } = await makeHelp(w.sid, { name: 'Raju K', status: 'BLACKLISTED' });
    await help.update({ statusReason: 'Theft complaint' });
    await makeLink(w.sid, help.id, w.units[0]!.id, w.adminId);
    const r = await entry({ personType: 'HELP', personId: help.id, direction: 'IN' });
    expect([r.status, r.body.code, r.body.errors?.[0]]).toEqual([
      422,
      'PERSON_BLACKLISTED',
      { field: 'person', message: 'Theft complaint' },
    ]);
    expect(await scount('staff_attendance', w.sid)).toBe(0);
    expect(
      await AuditLog.count({
        where: { action: 'staff.attendance.blocked_attempt', entityId: String(help.id) },
      }),
    ).toBe(1);
    expect((await notifiedUsers('staff.blacklisted_entry_attempt')).length).toBeGreaterThan(0);
    expect(events.some(e => e.event === 'staff.blocked_attempt')).toBe(true);
    // module 17 entry on the mobile of an ACTIVE help also blocks
    const { help: h2 } = await makeHelp(w.sid);
    await makeLink(w.sid, h2.id, w.units[0]!.id, w.adminId);
    setStaffPorts({ blacklist: { check: async () => ({ entryId: 9, reason: 'Gate list' }) } });
    const r2 = await entry({ personType: 'HELP', personId: h2.id, direction: 'IN' });
    expect([r2.status, r2.body.errors?.[0]?.message]).toEqual([422, 'Gate list']);
  });

  it('IN refusals: PERSON_NOT_ALLOWED, HELP_NO_ACTIVE_UNITS, LOCATION_NOT_FOUND, EVENT_TIME_INVALID; offline capture flagged', async () => {
    const { help } = await makeHelp(w.sid, { status: 'SUSPENDED' });
    await makeLink(w.sid, help.id, w.units[0]!.id, w.adminId);
    expect((await entry({ personType: 'HELP', personId: help.id, direction: 'IN' })).body.code).toBe(
      'PERSON_NOT_ALLOWED',
    );
    const { help: lone } = await makeHelp(w.sid);
    expect((await entry({ personType: 'HELP', personId: lone.id, direction: 'IN' })).body.code).toBe(
      'HELP_NO_ACTIVE_UNITS',
    );
    const { help: ended } = await makeHelp(w.sid, { status: 'INACTIVE' });
    expect((await entry({ personType: 'HELP', personId: ended.id, direction: 'IN' })).body.code).toBe(
      'HELP_NO_ACTIVE_UNITS',
    );
    const { staff } = await makeStaff(w.sid);
    const loc = await entry({
      personType: 'STAFF',
      personId: staff.id,
      direction: 'IN',
      locationNodeId: 999999,
    });
    expect([loc.status, loc.body.code]).toEqual([404, 'LOCATION_NOT_FOUND']);
    const future = new Date(now().getTime() + 5 * 60_000).toISOString();
    expect(
      (await entry({ personType: 'STAFF', personId: staff.id, direction: 'IN', occurredAt: future })).body
        .code,
    ).toBe('EVENT_TIME_INVALID');
    const past = new Date(now().getTime() - 3 * 3_600_000).toISOString();
    const ok = await entry({ personType: 'STAFF', personId: staff.id, direction: 'IN', occurredAt: past });
    expect([ok.status, ok.body.data.isOfflineCapture, ok.body.data.inAt]).toEqual([201, true, past]);
    const early = new Date(now().getTime() - 4 * 3_600_000).toISOString();
    const out = await entry({ personType: 'STAFF', personId: staff.id, direction: 'OUT', occurredAt: early });
    expect([out.status, out.body.code]).toEqual([422, 'EVENT_TIME_INVALID']);
    const missing = await entry({ personType: 'STAFF', personId: 999999, direction: 'IN' });
    expect([missing.status, missing.body.code]).toEqual([404, 'STAFF_NOT_FOUND']);
  });

  it('T20-18 entryRequiresVerification: 422 VERIFICATION_REQUIRED, then 201 with the override stored and audited', async () => {
    await setSetting(w.sid, 'staff.entryRequiresVerification', true);
    const { help } = await makeHelp(w.sid);
    await makeLink(w.sid, help.id, w.units[0]!.id, w.adminId);
    const no = await entry({ personType: 'HELP', personId: help.id, direction: 'IN' });
    expect([no.status, no.body.code]).toEqual([422, 'VERIFICATION_REQUIRED']);
    const yes = await entry({
      personType: 'HELP',
      personId: help.id,
      direction: 'IN',
      overrideReason: 'Owner confirmed on call',
    });
    expect(yes.status).toBe(201);
    const v = await StaffAttendance.findByPk(yes.body.data.visitId);
    expect(v!.overrideReason).toBe('Owner confirmed on call');
    expect(await AuditLog.count({ where: { action: 'staff.attendance.verification_overridden' } })).toBe(1);
    const { help: verified } = await makeHelp(w.sid);
    await verified.update({ verificationStatus: 'VERIFIED' });
    await makeVerification(w.sid, 'HELP', verified.id);
    await makeLink(w.sid, verified.id, w.units[1]!.id, w.adminId);
    expect((await entry({ personType: 'HELP', personId: verified.id, direction: 'IN' })).status).toBe(201);
  });

  it('T20-19 IN while an open visit is 17 hours old (limit 16): auto-closed with missingExit, new visit; younger → 409 ALREADY_INSIDE', async () => {
    const { staff } = await makeStaff(w.sid);
    const old = await makeVisit(w.sid, 'STAFF', staff.id, new Date(now().getTime() - 17 * 3_600_000));
    const r = await entry({ personType: 'STAFF', personId: staff.id, direction: 'IN' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    await old.reload();
    expect([old.missingExit, old.outMethod, old.outAt?.getTime()]).toEqual([
      true,
      'AUTO_CLOSE',
      old.inAt!.getTime(),
    ]);
    expect(await AuditLog.count({ where: { action: 'staff.attendance.auto_closed' } })).toBe(1);
    const again = await entry({ personType: 'STAFF', personId: staff.id, direction: 'IN' });
    expect([again.status, again.body.code]).toEqual([409, 'ALREADY_INSIDE']);
  });

  it('BR-20-30 staff IN is matched to the nearest published shift with lateMinutes on the first visit only', async () => {
    const { staff } = await makeStaff(w.sid);
    // now is 10:00 IST: the 09:00 shift is 60 minutes late; a 10:30 shift is nearer (30 min)
    const s1 = await makeShift(w.sid, staff.id, '2026-11-16', { startTime: '09:00', endTime: '17:00' });
    const r = await entry({ personType: 'STAFF', personId: staff.id, direction: 'IN' });
    expect(r.body.data.lateMinutes).toBe(60);
    expect((await StaffAttendance.findByPk(r.body.data.visitId))!.staffShiftId).toBe(s1.id);
    advance(5 * 60_000);
    await entry({ personType: 'STAFF', personId: staff.id, direction: 'OUT' });
    advance(5 * 60_000);
    const second = await entry({ personType: 'STAFF', personId: staff.id, direction: 'IN' });
    expect(second.body.data.lateMinutes).toBeNull();
  });

  it('check-in code: rotating payload valid for the current window; disabled → 422; feature off → 402', async () => {
    const r = await g.c('get', '/gate/staff/checkin-code');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.payload).toBe(checkinCode(w.sid, now()));
    expect(Date.parse(r.body.data.expiresAt)).toBeGreaterThan(now().getTime());
    await setSetting(w.sid, 'staff.selfCheckInEnabled', false);
    expect((await g.c('get', '/gate/staff/checkin-code')).body.code).toBe('SELF_CHECKIN_DISABLED');
    await featureOff(w.sid, 'staff.geo_fenced_self_check_in');
    expect((await g.c('get', '/gate/staff/checkin-code')).status).toBe(402);
  });

  it('access: no paired device 401, resident 403; T20-43 lookup and entries work while SUSPENDED, admin writes 423', async () => {
    const { help, passcode } = await makeHelp(w.sid);
    await makeLink(w.sid, help.id, w.units[0]!.id, w.adminId);
    const nd = await g.noDevice('post', '/gate/staff/lookup', { passcode });
    expect([nd.status, nd.body.code]).toEqual([401, 'DEVICE_NOT_PAIRED']);
    expect((await w.owners[0]!.c('get', '/gate/staff/inside')).status).toBe(403);
    await Society.update(lifecycleColumns('SUSPENDED') as never, { where: { id: w.sid } });
    await flushAcl();
    expect((await g.c('post', '/gate/staff/lookup', { passcode })).status).toBe(200);
    expect((await entry({ personType: 'HELP', personId: help.id, direction: 'IN' })).status).toBe(201);
    const write = await w.owners[0]!.c(
      'post',
      '/me/domestic-help/lookup',
      { mobile: '9876500001' },
      { headers: idem() },
    );
    expect([write.status, write.body.code]).toEqual([423, 'SOCIETY_SUSPENDED']);
  });

  it('feature staff.resident_entry_visibility off: entry recorded, no unit notification', async () => {
    await featureOff(w.sid, 'staff.resident_entry_visibility');
    const { help } = await makeHelp(w.sid);
    await makeLink(w.sid, help.id, w.units[0]!.id, w.adminId);
    const r = await entry({ personType: 'HELP', personId: help.id, direction: 'IN' });
    expect([r.status, r.body.data.notifiedUnits]).toEqual([201, 0]);
    expect(events.some(e => e.event === 'staff.help.entered')).toBe(false);
    setNow(now());
  });
});
