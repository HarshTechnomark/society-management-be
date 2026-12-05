import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AuditLog,
  DomesticHelp,
  DomesticHelpUnit,
  InboxItem,
  Notification,
  UnitResident,
  closeDb,
} from '../../../src/models';
import { setStaffPorts } from '../../../src/modules/staff/staff.ports';
import { lifecycle } from '../../../src/modules/staff/staff.lifecycle';
import { createHelpLink } from '../../../src/modules/staff/staff.helps.service';
import { runHelpLinkReconcile } from '../../../src/modules/staff/staff.helps.jobs';
import { staffTx } from '../../../src/modules/staff/staff.shared';
import { setSetting } from '../../helpers/committee';
import { idem } from '../../helpers/access';
import { events } from '../../helpers/auth';
import {
  makeHelp,
  makeLink,
  makeVisit,
  resetStaff,
  scount,
  staffWorld,
  type StaffWorld,
} from '../../helpers/staff';

afterAll(closeDb);

const notified = async (templateKey: string): Promise<number[]> => {
  const [a, b] = await Promise.all([
    InboxItem.findAll({ where: { templateKey }, attributes: ['userId'] }),
    Notification.findAll({ where: { templateKey }, attributes: ['userId'] }),
  ]);
  return [...new Set([...a, ...b].map(x => x.userId).filter((x): x is number => !!x))];
};
const audits = (action: string) => AuditLog.count({ where: { action } });
const slot = (unitId: number, o: Record<string, unknown> = {}) => ({
  unitId,
  slot1From: '07:30',
  slot1To: '09:00',
  ...o,
});

describe('8.9 / 8.10 / 8.12 admin domestic help (BR-20-2, 3, 13 … 19, 53, 55)', () => {
  let w: StaffWorld;
  beforeEach(async () => {
    await resetStaff();
    w = await staffWorld('PREMIUM');
  }, 180_000);

  it('creates a help with links (ACTIVE, masked phone, no passcode) and without links (INACTIVE); refuses a duplicate mobile with helpId', async () => {
    const a = await w.c(
      'post',
      '/domestic-help',
      {
        name: ' Sunita Pawar ',
        mobile: '+91 98200 11221',
        helpType: 'COOK',
        links: [slot(w.units[0]!.id), slot(w.units[1]!.id)],
      },
      { headers: idem() },
    );
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    expect(a.body.data).toMatchObject({
      name: 'Sunita Pawar',
      mobile: '98XXXXX221',
      status: 'ACTIVE',
      addedVia: 'ADMIN',
      verificationStatus: 'NOT_SUBMITTED',
      ratingAvg: null,
      insideNow: false,
      version: 1,
    });
    expect(a.body.data.units).toHaveLength(2);
    expect(a.body.data.links[0]).toMatchObject({
      status: 'ACTIVE',
      schedule: { workDaysMask: 127, slot1From: '07:30' },
    });
    expect(JSON.stringify(a.body)).not.toMatch(/passcode/i);
    expect(await audits('staff.help.created')).toBe(1);
    expect(await audits('staff.help_link.created')).toBe(2);
    expect(events.some(e => e.room === `unit:${w.units[0]!.id}` && e.event === 'staff.help.changed')).toBe(
      true,
    );

    const b = await w.c(
      'post',
      '/domestic-help',
      { name: 'Lata Shinde', helpType: 'MAID' },
      { headers: idem() },
    );
    expect(b.status).toBe(201);
    expect(b.body.data).toMatchObject({ status: 'INACTIVE', mobile: null, links: [] });

    const dup = await w.c(
      'post',
      '/domestic-help',
      { name: 'Other One', mobile: '9820011221', helpType: 'MAID' },
      { headers: idem() },
    );
    expect(dup.status).toBe(409);
    expect(dup.body.code ?? dup.body.error?.code).toBeDefined();
    expect(JSON.stringify(dup.body)).toContain('HELP_MOBILE_EXISTS');
    expect(dup.body.errors[0]).toMatchObject({ field: 'mobile', helpId: a.body.data.id });
  });

  it('T20-42 schedule rules: slot2From before slot1To → 422 SCHEDULE_INVALID; workDaysMask 0 → 400; duplicate unit → 400', async () => {
    const bad = await w.c(
      'post',
      '/domestic-help',
      {
        name: 'Asha G',
        helpType: 'MAID',
        links: [slot(w.units[0]!.id, { slot2From: '08:00', slot2To: '10:00' })],
      },
      { headers: idem() },
    );
    expect(bad.status).toBe(422);
    expect(JSON.stringify(bad.body)).toContain('SCHEDULE_INVALID');
    expect(bad.body.errors[0].field).toBe('slot2From');
    const zero = await w.c(
      'post',
      '/domestic-help',
      { name: 'Asha G', helpType: 'MAID', links: [slot(w.units[0]!.id, { workDaysMask: 0 })] },
      { headers: idem() },
    );
    expect(zero.status).toBe(400);
    const twice = await w.c(
      'post',
      '/domestic-help',
      { name: 'Asha G', helpType: 'MAID', links: [slot(w.units[0]!.id), slot(w.units[0]!.id)] },
      { headers: idem() },
    );
    expect(twice.status).toBe(400);
    expect(await DomesticHelp.count({ where: { societyId: w.sid } })).toBe(0);
  });

  it('lists without REJECTED by default, filters by q (name prefix, mobile digits), unit and status; detail reveal is audited', async () => {
    const { help: a } = await makeHelp(w.sid, { name: 'Sunita Pawar', mobile: '9820011221' });
    await makeHelp(w.sid, { name: 'Lata Shinde', mobile: '9820011999', status: 'REJECTED' });
    const { help: c } = await makeHelp(w.sid, { name: 'Manoj Kumar', helpType: 'DRIVER' });
    await makeLink(w.sid, c.id, w.units[2]!.id, w.adminId);
    const all = await w.c('get', '/domestic-help');
    expect(all.status).toBe(200);
    expect(all.body.data.map((x: { name: string }) => x.name)).toEqual(['Manoj Kumar', 'Sunita Pawar']);
    expect(all.body.pagination).toMatchObject({ total: 2, page: 1 });
    expect((await w.c('get', '/domestic-help?q=sun')).body.data.map((x: { id: number }) => x.id)).toEqual([
      a.id,
    ]);
    expect((await w.c('get', '/domestic-help?q=1221')).body.data.map((x: { id: number }) => x.id)).toEqual([
      a.id,
    ]);
    expect(
      (await w.c('get', `/domestic-help?unitId=${w.units[2]!.id}`)).body.data.map(
        (x: { id: number }) => x.id,
      ),
    ).toEqual([c.id]);
    expect((await w.c('get', '/domestic-help?status=REJECTED')).body.data).toHaveLength(1);
    const d = await w.c('get', `/domestic-help/${a.id}?reveal=contacts`);
    expect(d.status).toBe(200);
    expect(d.body.data.mobile).toBe('9820011221');
    expect(await audits('staff.help.contacts_revealed')).toBe(1);
    expect((await w.c('get', `/domestic-help/${a.id}`)).body.data.mobile).toBe('98XXXXX221');
  });

  it('T20-30 limits: help at helpMaxUnits and unit at unitMaxHelps → 422; same pair → 409 HELP_ALREADY_LINKED; SUSPENDED → 422 HELP_NOT_ADDABLE', async () => {
    await setSetting(w.sid, 'staff.helpMaxUnits', 2);
    await setSetting(w.sid, 'staff.unitMaxHelps', 1);
    const { help } = await makeHelp(w.sid);
    expect(
      (await w.c('post', `/domestic-help/${help.id}/links`, slot(w.units[0]!.id), { headers: idem() }))
        .status,
    ).toBe(201);
    const same = await w.c('post', `/domestic-help/${help.id}/links`, slot(w.units[0]!.id), {
      headers: idem(),
    });
    expect(same.status).toBe(409);
    expect(JSON.stringify(same.body)).toContain('HELP_ALREADY_LINKED');
    expect(
      (await w.c('post', `/domestic-help/${help.id}/links`, slot(w.units[1]!.id), { headers: idem() }))
        .status,
    ).toBe(201);
    const third = await w.c('post', `/domestic-help/${help.id}/links`, slot(w.units[2]!.id), {
      headers: idem(),
    });
    expect(third.status).toBe(422);
    expect(JSON.stringify(third.body)).toContain('HELP_UNIT_LIMIT_REACHED');
    const { help: other } = await makeHelp(w.sid);
    const unitFull = await w.c('post', `/domestic-help/${other.id}/links`, slot(w.units[0]!.id), {
      headers: idem(),
    });
    expect(unitFull.status).toBe(422);
    expect(JSON.stringify(unitFull.body)).toContain('UNIT_HELP_LIMIT_REACHED');
    const { help: susp } = await makeHelp(w.sid, { status: 'SUSPENDED' });
    const na = await w.c('post', `/domestic-help/${susp.id}/links`, slot(w.units[2]!.id), {
      headers: idem(),
    });
    expect(na.status).toBe(422);
    expect(JSON.stringify(na.body)).toContain('HELP_NOT_ADDABLE');
  });

  it('T20-31 two parallel links when the help has one slot left: exactly one succeeds, the other gets HELP_UNIT_LIMIT_REACHED', async () => {
    await setSetting(w.sid, 'staff.helpMaxUnits', 2);
    const { help } = await makeHelp(w.sid);
    await makeLink(w.sid, help.id, w.units[0]!.id, w.adminId);
    const res = await Promise.allSettled([
      createHelpLink(w.admin, help.id, slot(w.units[1]!.id) as never),
      createHelpLink(w.admin, help.id, slot(w.units[2]!.id) as never),
    ]);
    expect(res.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    const rej = res.find(r => r.status === 'rejected') as PromiseRejectedResult;
    expect(rej.reason.code).toBe('HELP_UNIT_LIMIT_REACHED');
    expect(await scount('domestic_help_units', w.sid, "status = 'ACTIVE'")).toBe(2);
  });

  it('BR-20-15 linking an INACTIVE help makes it ACTIVE; BR-20-19 ending the last link makes it INACTIVE and tells the unit', async () => {
    const { help } = await makeHelp(w.sid, { status: 'INACTIVE' });
    const l = await w.c('post', `/domestic-help/${help.id}/links`, slot(w.units[0]!.id), { headers: idem() });
    expect(l.status).toBe(201);
    expect(l.body.data).toMatchObject({
      status: 'ACTIVE',
      addedVia: 'ADMIN',
      unitLabel: w.units[0]!.label,
      startDate: '2026-11-16',
    });
    expect((await help.reload()).status).toBe('ACTIVE');
    const patch = await w.c('patch', `/domestic-help/links/${l.body.data.linkId}`, {
      slot1To: '10:00',
      notifyOnExit: true,
      version: 1,
    });
    expect(patch.status, JSON.stringify(patch.body)).toBe(200);
    expect(patch.body.data).toMatchObject({ schedule: { slot1To: '10:00' }, notifyOnExit: true, version: 2 });
    const stale = await w.c('post', `/domestic-help/links/${l.body.data.linkId}/end`, {
      reason: 'Left the job',
      version: 1,
    });
    expect(stale.status).toBe(409);
    expect(JSON.stringify(stale.body)).toContain('STALE_VERSION');
    const end = await w.c('post', `/domestic-help/links/${l.body.data.linkId}/end`, {
      reason: 'Left the job',
      version: 2,
    });
    expect(end.status, JSON.stringify(end.body)).toBe(200);
    expect(end.body.data).toMatchObject({
      status: 'ENDED',
      endReason: 'REMOVED_BY_ADMIN',
      endDate: '2026-11-16',
    });
    expect((await help.reload()).status).toBe('INACTIVE');
    expect(await audits('staff.help.inactivated')).toBe(1);
    expect(await notified('staff.help_link_ended')).toContain(w.owners[0]!.userId);
    const again = await w.c('post', `/domestic-help/links/${l.body.data.linkId}/end`, {
      reason: 'Left the job',
      version: 3,
    });
    expect(again.status).toBe(409);
    expect(JSON.stringify(again.body)).toContain('INVALID_STATE');
  });

  it('approve (T20-32 maker-checker, T20-33 already ACTIVE) and reject a resident-added help', async () => {
    const { help: mine } = await makeHelp(w.sid, {
      status: 'PENDING_APPROVAL',
      addedVia: 'RESIDENT',
      createdBy: w.adminId,
    });
    const mc = await w.c('post', `/domestic-help/${mine.id}/approve`, { version: 1 });
    expect(mc.status).toBe(409);
    expect(JSON.stringify(mc.body)).toContain('MAKER_CHECKER_VIOLATION');

    const owner = w.owners[0]!;
    const { help } = await makeHelp(w.sid, {
      status: 'PENDING_APPROVAL',
      addedVia: 'RESIDENT',
      createdBy: owner.userId,
    });
    await makeLink(w.sid, help.id, w.units[0]!.id, owner.userId, {
      status: 'PENDING_APPROVAL',
      addedVia: 'RESIDENT',
    });
    const ok = await w.c('post', `/domestic-help/${help.id}/approve`, { version: 1 });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data).toMatchObject({ status: 'ACTIVE', version: 2 });
    expect(ok.body.data.approvedAt).toBeTruthy();
    expect(ok.body.data.links[0].status).toBe('ACTIVE');
    expect(await notified('staff.help_approved')).toEqual([owner.userId]);
    expect(events.some(e => e.event === 'staff.help.pending_changed')).toBe(true);
    const twice = await w.c('post', `/domestic-help/${help.id}/approve`, { version: 2 });
    expect(twice.status).toBe(409);
    expect(JSON.stringify(twice.body)).toContain('INVALID_STATE');

    const { help: r } = await makeHelp(w.sid, {
      status: 'PENDING_APPROVAL',
      addedVia: 'RESIDENT',
      createdBy: owner.userId,
    });
    await makeLink(w.sid, r.id, w.units[1]!.id, owner.userId, {
      status: 'PENDING_APPROVAL',
      addedVia: 'RESIDENT',
    });
    const rej = await w.c('post', `/domestic-help/${r.id}/reject`, {
      reason: 'No police verification',
      version: 1,
    });
    expect(rej.status).toBe(200);
    expect(rej.body.data).toMatchObject({ status: 'REJECTED', statusReason: 'No police verification' });
    expect(rej.body.data.links[0]).toMatchObject({ status: 'REJECTED', endReason: 'HELP_REJECTED' });
    expect(await notified('staff.help_rejected')).toEqual([owner.userId]);
    const edit = await w.c('patch', `/domestic-help/${r.id}`, { name: 'New Name', version: 2 });
    expect(edit.status).toBe(409);
  });

  it('T20-24 committee member approves → 403; T20-28 Starter society → 402', async () => {
    const { help } = await makeHelp(w.sid, {
      status: 'PENDING_APPROVAL',
      addedVia: 'RESIDENT',
      createdBy: w.owners[0]!.userId,
    });
    const r = await w.committee.c('post', `/domestic-help/${help.id}/approve`, { version: 1 });
    expect(r.status).toBe(403);
    await resetStaff();
    const s = await staffWorld('STARTER');
    expect((await s.c('get', '/domestic-help')).status).toBe(402);
  });

  it('PATCH edits, checks the mobile and the version; suspend / reactivate (ACTIVE or INACTIVE; refused while module 17 lists her)', async () => {
    const { help } = await makeHelp(w.sid, { mobile: '9820011221' });
    await makeHelp(w.sid, { mobile: '9820011222' });
    await makeLink(w.sid, help.id, w.units[0]!.id, w.adminId);
    const clash = await w.c('patch', `/domestic-help/${help.id}`, { mobile: '9820011222', version: 1 });
    expect(clash.status).toBe(409);
    expect(JSON.stringify(clash.body)).toContain('HELP_MOBILE_EXISTS');
    const p = await w.c('patch', `/domestic-help/${help.id}`, {
      name: 'Sunita P Pawar',
      address: 'Room 4, Wadi',
      version: 1,
    });
    expect(p.status).toBe(200);
    expect(p.body.data).toMatchObject({ name: 'Sunita P Pawar', address: 'Room 4, Wadi', version: 2 });
    const s = await w.c('post', `/domestic-help/${help.id}/suspend`, {
      reason: 'Complaint received',
      version: 2,
    });
    expect(s.body.data).toMatchObject({ status: 'SUSPENDED', statusReason: 'Complaint received' });
    setStaffPorts({ blacklist: { check: async () => ({ entryId: 1, reason: 'Theft reported' }) } });
    const blocked = await w.c('post', `/domestic-help/${help.id}/reactivate`, { version: 3 });
    expect(blocked.status).toBe(422);
    expect(blocked.body.errors[0]).toMatchObject({ field: 'person', message: 'Theft reported' });
    setStaffPorts();
    const re = await w.c('post', `/domestic-help/${help.id}/reactivate`, { version: 3 });
    expect(re.status).toBe(200);
    expect(re.body.data.status).toBe('ACTIVE');
    expect(await audits('staff.help.reactivated')).toBe(1);
  });

  it('BR-20-53 blacklist through module 17 (entry id, residents told), twice → 409; unblacklist → SUSPENDED, again → 409 NOT_BLACKLISTED', async () => {
    const { help } = await makeHelp(w.sid, { mobile: '9820011221' });
    await makeLink(w.sid, help.id, w.units[0]!.id, w.adminId);
    const b = await w.c('post', `/domestic-help/${help.id}/blacklist`, {
      reason: 'Theft reported',
      version: 1,
    });
    expect(b.status, JSON.stringify(b.body)).toBe(200);
    expect(b.body.data).toMatchObject({ id: help.id, status: 'BLACKLISTED' });
    expect(b.body.data.blacklistEntryId).toBeGreaterThan(0);
    expect(await notified('staff.help_blocked')).toContain(w.owners[0]!.userId);
    expect(events.some(e => e.room === `society:${w.sid}:gate` && e.event === 'staff.changed')).toBe(true);
    const twice = await w.c('post', `/domestic-help/${help.id}/blacklist`, {
      reason: 'Theft reported',
      version: 2,
    });
    expect(JSON.stringify(twice.body)).toContain('ALREADY_BLACKLISTED');
    const u = await w.c('post', `/domestic-help/${help.id}/unblacklist`, {
      reason: 'Police cleared her',
      version: 2,
    });
    expect(u.status, JSON.stringify(u.body)).toBe(200);
    expect(u.body.data).toMatchObject({ status: 'SUSPENDED', blacklistEntryId: null });
    const again = await w.c('post', `/domestic-help/${help.id}/unblacklist`, {
      reason: 'Police cleared her',
      version: 3,
    });
    expect(again.status).toBe(409);
    expect(JSON.stringify(again.body)).toContain('NOT_BLACKLISTED');
    // a help without a mobile is blacklisted locally
    const { help: nm } = await makeHelp(w.sid, { mobile: null });
    const local = await w.c('post', `/domestic-help/${nm.id}/blacklist`, {
      reason: 'Theft reported',
      version: 1,
    });
    expect(local.body.data).toMatchObject({ status: 'BLACKLISTED', blacklistEntryId: null });
  });

  it('8.7 credential read is audited; regenerate QR bumps qrVersion and tells residents; REJECTED → 409', async () => {
    const { help, passcode } = await makeHelp(w.sid);
    await makeLink(w.sid, help.id, w.units[0]!.id, w.adminId);
    const g = await w.c('get', `/domestic-help/${help.id}/credential`);
    expect(g.status).toBe(200);
    expect(g.body.data).toMatchObject({ personType: 'HELP', personId: help.id, passcode, qrVersion: 1 });
    expect(g.body.data.qrPayload).toMatch(new RegExp(`^SA1\\.${w.sid}\\.H\\.${help.id}\\.1\\.`));
    expect(await audits('staff.help.credential_viewed')).toBe(1);
    const r = await w.c('post', `/domestic-help/${help.id}/credential/regenerate`, {
      passcode: true,
      qr: true,
      version: 1,
    });
    expect(r.status).toBe(200);
    expect(r.body.data.qrVersion).toBe(2);
    expect(r.body.data.passcode).toMatch(/^[5-9]\d{5}$/);
    expect(await notified('staff.help_credential_changed')).toContain(w.owners[0]!.userId);
    const log = await AuditLog.findOne({ where: { action: 'staff.help.credential_regenerated' } });
    expect(JSON.stringify(log)).not.toContain(r.body.data.passcode);
    expect(
      (
        await w.c('post', `/domestic-help/${help.id}/credential/regenerate`, {
          passcode: false,
          qr: false,
          version: 2,
        })
      ).status,
    ).toBe(400);
    const { help: rej } = await makeHelp(w.sid, { status: 'REJECTED' });
    expect((await w.c('get', `/domestic-help/${rej.id}/credential`)).status).toBe(409);
  });

  it('BR-20-37 admin absence: 201, other linked flats told, overlap → 409, range → 422', async () => {
    const { help } = await makeHelp(w.sid);
    await makeLink(w.sid, help.id, w.units[0]!.id, w.adminId);
    await makeLink(w.sid, help.id, w.units[2]!.id, w.adminId);
    const a = await w.c(
      'post',
      `/domestic-help/${help.id}/absences`,
      { fromDate: '2026-11-18', toDate: '2026-11-20', reason: 'Village' },
      { headers: idem() },
    );
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    expect(a.body.data).toMatchObject({
      domesticHelpId: help.id,
      fromDate: '2026-11-18',
      toDate: '2026-11-20',
      leaveStatus: 'APPROVED',
    });
    expect((await notified('staff.help_absence_intimated')).sort()).toEqual(
      [w.owners[0]!.userId, w.owners[2]!.userId].sort(),
    );
    const o = await w.c(
      'post',
      `/domestic-help/${help.id}/absences`,
      { fromDate: '2026-11-20', toDate: '2026-11-21' },
      { headers: idem() },
    );
    expect(o.status).toBe(409);
    expect(JSON.stringify(o.body)).toContain('LEAVE_OVERLAP');
    const past = await w.c(
      'post',
      `/domestic-help/${help.id}/absences`,
      { fromDate: '2026-11-10', toDate: '2026-11-11' },
      { headers: idem() },
    );
    expect(JSON.stringify(past.body)).toContain('LEAVE_RANGE_INVALID');
    const long = await w.c(
      'post',
      `/domestic-help/${help.id}/absences`,
      { fromDate: '2026-11-25', toDate: '2026-12-31' },
      { headers: idem() },
    );
    expect(long.status).toBe(422);
    const d = await w.c('get', `/domestic-help/${help.id}`);
    expect(d.body.data.upcomingAbsences).toHaveLength(1);
  });

  it('T20-45 delete with visits → 409 PERSON_HAS_RECORDS; without → 204, links end HELP_DELETED', async () => {
    const { help } = await makeHelp(w.sid);
    await makeVisit(w.sid, 'HELP', help.id, new Date('2026-11-15T02:00:00Z'), {
      outAt: new Date('2026-11-15T03:00:00Z'),
    });
    const r = await w.c('delete', `/domestic-help/${help.id}`, { reason: 'Duplicate record', version: 1 });
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).toContain('PERSON_HAS_RECORDS');
    const { help: h2 } = await makeHelp(w.sid);
    const l = await makeLink(w.sid, h2.id, w.units[0]!.id, w.adminId);
    const d = await w.c('delete', `/domestic-help/${h2.id}`, { reason: 'Duplicate record', version: 1 });
    expect(d.status, JSON.stringify(d.body)).toBe(204);
    expect((await l.reload()).endReason).toBe('HELP_DELETED');
    expect(await DomesticHelp.findByPk(h2.id)).toBeNull();
    expect((await w.c('get', `/domestic-help/${h2.id}`)).status).toBe(404);
  });

  it('T20-21 ids of another society answer 404 HELP_NOT_FOUND / HELP_LINK_NOT_FOUND', async () => {
    const other = await staffWorld('PREMIUM');
    const { help } = await makeHelp(other.sid);
    const link = await makeLink(other.sid, help.id, other.units[0]!.id, other.adminId);
    for (const [m, p, body] of [
      ['get', `/domestic-help/${help.id}`, undefined],
      ['patch', `/domestic-help/${help.id}`, { name: 'Xx Yy', version: 1 }],
      ['post', `/domestic-help/${help.id}/suspend`, { reason: 'Testing it', version: 1 }],
      ['get', `/domestic-help/${help.id}/credential`, undefined],
      ['post', `/domestic-help/${help.id}/blacklist`, { reason: 'Testing it', version: 1 }],
    ] as const) {
      const r = await w.c(m, p, body);
      expect(r.status, p).toBe(404);
      expect(JSON.stringify(r.body)).toContain('HELP_NOT_FOUND');
    }
    const e = await w.c('post', `/domestic-help/links/${link.id}/end`, { reason: 'Testing it', version: 1 });
    expect(e.status).toBe(404);
    expect(JSON.stringify(e.body)).toContain('HELP_LINK_NOT_FOUND');
    const pl = await w.c('patch', `/domestic-help/links/${link.id}`, { notifyOnExit: true, version: 1 });
    expect(JSON.stringify(pl.body)).toContain('HELP_LINK_NOT_FOUND');
    const lk = await w.c('post', `/domestic-help/${help.id}/links`, slot(w.units[0]!.id), {
      headers: idem(),
    });
    expect(JSON.stringify(lk.body)).toContain('HELP_NOT_FOUND');
  });

  it('BR-20-20 reconcile ends a link whose resident adder left the flat (help → INACTIVE), keeps admin links; second run changes nothing', async () => {
    const owner = w.owners[0]!;
    const { help } = await makeHelp(w.sid);
    const l = await makeLink(w.sid, help.id, w.units[0]!.id, owner.userId, { addedVia: 'RESIDENT' });
    const { help: h2 } = await makeHelp(w.sid);
    const keep = await makeLink(w.sid, h2.id, w.units[0]!.id, w.adminId, { addedVia: 'ADMIN' });
    expect(await runHelpLinkReconcile()).toBe(0);
    await UnitResident.update({ toDate: '2026-11-15', endReason: 'MOVED_OUT' } as never, {
      where: { residentId: owner.residentId },
    });
    expect(await runHelpLinkReconcile()).toBe(1);
    expect((await l.reload()).endReason).toBe('ADDER_LEFT_UNIT');
    expect((await help.reload()).status).toBe('INACTIVE');
    expect((await keep.reload()).status).toBe('ACTIVE');
    expect(await runHelpLinkReconcile()).toBe(0);
  });

  it('lifecycle seams used by 20.4: resident link on a PENDING help is PENDING; endLink with notifyOthers false sends nothing', async () => {
    const owner = w.owners[1]!;
    const { help } = await makeHelp(w.sid, {
      status: 'PENDING_APPROVAL',
      addedVia: 'RESIDENT',
      createdBy: owner.userId,
    });
    const link = await staffTx(t =>
      lifecycle.createLink(
        owner.ctx,
        help.id,
        slot(w.units[1]!.id) as never,
        { addedVia: 'RESIDENT', addedByUserId: owner.userId },
        t,
      ),
    );
    expect(link.status).toBe('PENDING_APPROVAL');
    const ended = await staffTx(t =>
      lifecycle.endLink(
        owner.ctx,
        link.id,
        { endReason: 'REMOVED_BY_RESIDENT', endedByUserId: owner.userId, notifyOthers: false },
        t,
      ),
    );
    expect(ended.status).toBe('ENDED');
    expect((await help.reload()).status).toBe('PENDING_APPROVAL');
    expect(await notified('staff.help_link_ended')).toEqual([]);
    expect(await DomesticHelpUnit.count({ where: { societyId: w.sid } })).toBe(1);
  });
});
