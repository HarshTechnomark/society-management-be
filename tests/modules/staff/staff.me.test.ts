import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditLog, DomesticHelp, StaffAttendance, UnitResident, closeDb } from '../../../src/models';
import { now } from '../../../src/lib/clock';
import { resetRateLimits } from '../../../src/middlewares/rateLimit.middleware';
import { lifecycle } from '../../../src/modules/staff/staff.lifecycle';
import { helps } from '../../../src/modules/staff/staff.public';
import { idem } from '../../helpers/access';
import { notifiedUsers } from '../../helpers/gate';
import { residentUser } from '../../helpers/residents';
import {
  makeHelp,
  makeLeave,
  makeLink,
  makeVisit,
  resetStaff,
  staffWorld,
  type StaffWorld,
} from '../../helpers/staff';

afterAll(closeDb);

/**
 * 20.2's real `lifecycle.createLink` / `endLink` / `createHelpAbsence` run; the spies only record the calls so the tests can assert what the
 * resident routes passed to them.
 */
function seamSpies() {
  return {
    createLink: vi.spyOn(lifecycle, 'createLink'),
    endLink: vi.spyOn(lifecycle, 'endLink'),
    createHelpAbsence: vi.spyOn(lifecycle, 'createHelpAbsence'),
  };
}

describe('20.4 resident daily help (/me/domestic-help)', () => {
  let w: StaffWorld;
  let seams: ReturnType<typeof seamSpies>;
  beforeEach(async () => {
    await resetStaff();
    await resetRateLimits();
    w = await staffWorld('PREMIUM');
    seams = seamSpies();
  });
  afterEach(() => vi.restoreAllMocks());
  const owner = () => w.owners[0]!;
  const slot = { slot1From: '07:30', slot1To: '09:00' };

  it('list and detail: own flat only, unmasked phone for ACTIVE links, today state, absences and published reviews', async () => {
    const { help } = await makeHelp(w.sid, { name: 'Sunita Pawar', mobile: '9820011221' });
    const mine = await makeLink(w.sid, help.id, w.units[0]!.id, w.adminId);
    const theirs = await makeLink(w.sid, help.id, w.units[2]!.id, w.adminId);
    await theirs.update({
      ratingStars: 5,
      reviewText: 'Very good',
      reviewStatus: 'PUBLISHED',
      reviewedAt: now(),
    });
    await makeVisit(w.sid, 'HELP', help.id, new Date(now().getTime() - 30 * 60_000));
    await makeLeave(w.sid, 'HELP', help.id, '2026-11-20', '2026-11-21', { requestedBy: w.owners[2]!.userId });
    const list = await owner().c('get', '/me/domestic-help');
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.data.items).toHaveLength(1);
    expect(list.body.data.items[0]).toMatchObject({
      linkId: mine.id,
      unitLabel: 'A-101',
      status: 'ACTIVE',
      help: { id: help.id, name: 'Sunita Pawar', mobile: '9820011221', helpType: 'COOK' },
      schedule: { workDaysMask: 126, slot1From: '07:30', slot1To: '09:00', slot2From: null, slot2To: null },
      today: { state: 'INSIDE', lastOutAt: null },
      myReview: null,
      canReview: true,
    });
    const detail = await owner().c('get', `/me/domestic-help/links/${mine.id}`);
    expect(detail.body.data.reviews).toEqual([
      { ratingStars: 5, reviewText: 'Very good', reviewedAt: expect.any(String) },
    ]);
    expect(detail.body.data.absences).toMatchObject([{ fromDate: '2026-11-20', reportedByMe: false }]);
    expect(JSON.stringify(detail.body.data)).not.toContain('A-201');
    const other = await owner().c('get', '/me/domestic-help', undefined, {
      query: { unitId: String(w.units[2]!.id) },
    });
    expect([other.status, other.body.code]).toEqual([404, 'UNIT_NOT_FOUND']);
  });

  it('T20-22 another flat’s link, visits and credential are 404 HELP_LINK_NOT_FOUND', async () => {
    const { help } = await makeHelp(w.sid);
    const theirs = await makeLink(w.sid, help.id, w.units[2]!.id, w.adminId);
    for (const path of ['', '/credential', '/visits?fromDate=2026-11-01&toDate=2026-11-16']) {
      const [p, q] = path.split('?');
      const query = q ? Object.fromEntries(new URLSearchParams(q)) : undefined;
      const r = await owner().c('get', `/me/domestic-help/links/${theirs.id}${p}`, undefined, { query });
      expect([r.status, r.body.code], path).toEqual([404, 'HELP_LINK_NOT_FOUND']);
    }
    const r = await owner().c('patch', `/me/domestic-help/links/${theirs.id}`, {
      version: 1,
      notifyOnExit: true,
    });
    expect(r.body.code).toBe('HELP_LINK_NOT_FOUND');
  });

  it('lookup: display name only, ALREADY_LINKED, NOT_AVAILABLE, not found; audited with a masked mobile', async () => {
    const { help } = await makeHelp(w.sid, { name: 'Sunita Pawar', mobile: '9820011221' });
    const r = await owner().c('post', '/me/domestic-help/lookup', { mobile: '+91 98200 11221' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toEqual({
      found: true,
      helpId: help.id,
      displayName: 'Sunita P.',
      helpType: 'COOK',
      photoFileId: null,
      verificationStatus: 'NOT_SUBMITTED',
      ratingAvg: null,
      ratingCount: 0,
      canAdd: true,
    });
    await makeLink(w.sid, help.id, w.units[0]!.id, w.adminId);
    expect(
      (await owner().c('post', '/me/domestic-help/lookup', { mobile: '9820011221' })).body.data.reason,
    ).toBe('ALREADY_LINKED');
    await makeHelp(w.sid, { mobile: '9820011222', status: 'SUSPENDED' });
    expect(
      (await owner().c('post', '/me/domestic-help/lookup', { mobile: '9820011222' })).body.data,
    ).toMatchObject({
      canAdd: false,
      reason: 'NOT_AVAILABLE',
    });
    expect((await owner().c('post', '/me/domestic-help/lookup', { mobile: '9820011999' })).body.data).toEqual(
      {
        found: false,
      },
    );
    const a = await AuditLog.findOne({
      where: { action: 'staff.help.looked_up', entityId: String(help.id) },
    });
    expect(JSON.stringify(a!.get({ plain: true }))).not.toContain('9820011221');
  });

  it('add an existing help (no approval needed) and a new help (pending approval, approvers told); errors', async () => {
    const { help } = await makeHelp(w.sid, { status: 'INACTIVE' });
    const a = await owner().c(
      'post',
      '/me/domestic-help',
      { unitId: w.units[0]!.id, domesticHelpId: help.id, ...slot, notifyOnExit: true },
      { headers: idem() },
    );
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    expect(a.body.data).toMatchObject({ status: 'ACTIVE', pendingApproval: false, notifyOnExit: true });
    expect(seams.createLink).toHaveBeenCalledWith(
      expect.anything(),
      help.id,
      expect.objectContaining({ unitId: w.units[0]!.id, workDaysMask: 127 }),
      { addedVia: 'RESIDENT', addedByUserId: owner().userId },
      expect.anything(),
    );
    const n = await owner().c(
      'post',
      '/me/domestic-help',
      {
        unitId: w.units[0]!.id,
        newHelp: { name: 'Meena Kale', mobile: '9820055501', helpType: 'MAID' },
        ...slot,
      },
      { headers: idem() },
    );
    expect(n.status, JSON.stringify(n.body)).toBe(201);
    expect(n.body.data).toMatchObject({
      status: 'PENDING_APPROVAL',
      pendingApproval: true,
      help: { status: 'PENDING_APPROVAL' },
    });
    const created = await DomesticHelp.findByPk(n.body.data.help.id);
    expect([created!.addedVia, created!.createdBy]).toEqual(['RESIDENT', owner().userId]);
    expect(await notifiedUsers('staff.help_pending_approval')).toContain(w.adminId);
    const dup = await owner().c(
      'post',
      '/me/domestic-help',
      {
        unitId: w.units[0]!.id,
        newHelp: { name: 'Other Name', mobile: '9820055501', helpType: 'MAID' },
        ...slot,
      },
      { headers: idem() },
    );
    expect([dup.status, dup.body.code, dup.body.errors]).toEqual([409, 'HELP_MOBILE_EXISTS', undefined]);
    const both = await owner().c(
      'post',
      '/me/domestic-help',
      {
        unitId: w.units[0]!.id,
        domesticHelpId: help.id,
        newHelp: { name: 'X Y', helpType: 'MAID' },
        ...slot,
      },
      { headers: idem() },
    );
    expect(both.status).toBe(400);
    const bad = await owner().c(
      'post',
      '/me/domestic-help',
      {
        unitId: w.units[0]!.id,
        newHelp: { name: 'Asha Bai', helpType: 'MAID' },
        slot1From: '09:00',
        slot1To: '08:00',
      },
      { headers: idem() },
    );
    expect([bad.status, bad.body.code]).toEqual([422, 'SCHEDULE_INVALID']);
    const other = await owner().c(
      'post',
      '/me/domestic-help',
      { unitId: w.units[2]!.id, domesticHelpId: help.id, ...slot },
      { headers: idem() },
    );
    expect([other.status, other.body.code]).toEqual([404, 'UNIT_NOT_FOUND']);
  });

  it('T20-29 an owner who does not reside in the flat cannot add help (422 NOT_RESIDING_IN_UNIT); T20-25 family member 403', async () => {
    const { help } = await makeHelp(w.sid);
    const landlord = w.owners[1]!;
    // the landlord of the rented flat lives elsewhere
    await UnitResident.update(
      { isResiding: false },
      { where: { unitId: w.units[1]!.id, residentId: landlord.residentId } },
    );
    const r = await landlord.c(
      'post',
      '/me/domestic-help',
      { unitId: w.units[1]!.id, domesticHelpId: help.id, ...slot },
      { headers: idem() },
    );
    expect([r.status, r.body.code]).toEqual([422, 'NOT_RESIDING_IN_UNIT']);
    const tenant = await w.tenantA102.c(
      'post',
      '/me/domestic-help',
      { unitId: w.units[1]!.id, domesticHelpId: help.id, ...slot },
      { headers: idem() },
    );
    expect(tenant.status, JSON.stringify(tenant.body)).toBe(201);
    const fam = await residentUser(w.society, w.units[0]!.id, { relation: 'FAMILY', name: 'Family Member' });
    const f = await fam.c(
      'post',
      '/me/domestic-help',
      { unitId: w.units[0]!.id, domesticHelpId: help.id, ...slot },
      { headers: idem() },
    );
    expect([f.status, f.body.code]).toEqual([403, 'PERMISSION_DENIED']);
    expect((await fam.c('get', '/me/domestic-help')).status).toBe(200);
  });

  it('edit (version, schedule rules) and remove (endLink seam, REMOVED_BY_RESIDENT); ended links refuse edits', async () => {
    const { help } = await makeHelp(w.sid);
    const l = await makeLink(w.sid, help.id, w.units[0]!.id, w.adminId);
    const p = await owner().c('patch', `/me/domestic-help/links/${l.id}`, {
      version: 1,
      slot2From: '18:00',
      slot2To: '19:00',
      absenceGraceMinutes: 30,
    });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.data).toMatchObject({
      schedule: { slot2From: '18:00', slot2To: '19:00' },
      absenceGraceMinutes: 30,
      version: 2,
    });
    expect(
      (await owner().c('patch', `/me/domestic-help/links/${l.id}`, { version: 1, notifyOnExit: true })).body
        .code,
    ).toBe('STALE_VERSION');
    const bad = await owner().c('patch', `/me/domestic-help/links/${l.id}`, {
      version: 2,
      slot2From: '08:00',
    });
    expect([bad.status, bad.body.code, bad.body.errors?.[0]?.field]).toEqual([
      422,
      'SCHEDULE_INVALID',
      'slot2From',
    ]);
    expect(
      (await owner().c('patch', `/me/domestic-help/links/${l.id}`, { version: 2, workDaysMask: 0 })).status,
    ).toBe(400);
    const e = await owner().c('post', `/me/domestic-help/links/${l.id}/end`, { version: 2 });
    expect([e.status, e.body.data.status]).toEqual([200, 'ENDED']);
    expect(seams.endLink).toHaveBeenCalledWith(
      expect.anything(),
      l.id,
      { endReason: 'REMOVED_BY_RESIDENT', endedByUserId: owner().userId, notifyOthers: true },
      expect.anything(),
    );
    const after = await owner().c('patch', `/me/domestic-help/links/${l.id}`, {
      version: 3,
      notifyOnExit: true,
    });
    expect([after.status, after.body.code]).toEqual([409, 'INVALID_STATE']);
  });

  it('BR-20-56 visits: at most 31 days, 90 days back, ENDED links up to endDate; no gate or unit in the rows', async () => {
    const { help } = await makeHelp(w.sid);
    const l = await makeLink(w.sid, help.id, w.units[0]!.id, w.adminId);
    await makeVisit(w.sid, 'HELP', help.id, new Date('2026-11-14T02:00:00Z'), {
      outAt: new Date('2026-11-14T03:30:00Z'),
    });
    await makeVisit(w.sid, 'HELP', help.id, new Date('2026-11-15T02:00:00Z'), { voided: true });
    const r = await owner().c('get', `/me/domestic-help/links/${l.id}/visits`, undefined, {
      query: { fromDate: '2026-11-01', toDate: '2026-11-16' },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.items).toEqual([
      {
        inAt: '2026-11-14T02:00:00.000Z',
        outAt: '2026-11-14T03:30:00.000Z',
        missingExit: false,
        isOfflineCapture: false,
      },
    ]);
    for (const q of [
      { fromDate: '2026-10-01', toDate: '2026-11-16' },
      { fromDate: '2026-08-01', toDate: '2026-08-10' },
    ]) {
      const bad = await owner().c('get', `/me/domestic-help/links/${l.id}/visits`, undefined, { query: q });
      expect([bad.status, bad.body.code]).toEqual([422, 'VISIT_RANGE_INVALID']);
    }
    await l.update({ status: 'ENDED', endDate: '2026-11-10', endReason: 'REMOVED_BY_ADMIN' });
    const ended = await owner().c('get', `/me/domestic-help/links/${l.id}/visits`, undefined, {
      query: { fromDate: '2026-11-01', toDate: '2026-11-16' },
    });
    expect(ended.body.code).toBe('VISIT_RANGE_INVALID');
  });

  it('credential for an ACTIVE link (audited, no-store); pending link → 409', async () => {
    const { help, passcode } = await makeHelp(w.sid);
    const l = await makeLink(w.sid, help.id, w.units[0]!.id, w.adminId);
    const r = await owner().c('get', `/me/domestic-help/links/${l.id}/credential`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({ personType: 'HELP', personId: help.id, passcode, qrVersion: 1 });
    expect(await AuditLog.count({ where: { action: 'staff.help.credential_viewed' } })).toBe(1);
    await l.update({ status: 'PENDING_APPROVAL' });
    expect((await owner().c('get', `/me/domestic-help/links/${l.id}/credential`)).status).toBe(409);
  });

  it('absences: created through the seam (201, reportedByMe), cancelled by the creator only (204), past ones refused', async () => {
    const { help } = await makeHelp(w.sid);
    const l = await makeLink(w.sid, help.id, w.units[0]!.id, w.adminId);
    const a = await owner().c(
      'post',
      `/me/domestic-help/links/${l.id}/absences`,
      { fromDate: '2026-11-18', toDate: '2026-11-19', reason: 'Village visit' },
      { headers: idem() },
    );
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    expect(a.body.data).toMatchObject({
      domesticHelpId: help.id,
      leaveStatus: 'APPROVED',
      reportedByMe: true,
    });
    expect(seams.createHelpAbsence).toHaveBeenCalledWith(
      expect.anything(),
      help.id,
      expect.objectContaining({ reportedForUnitId: w.units[0]!.id, requestedVia: 'RESIDENT' }),
      expect.anything(),
    );
    const someoneElse = await w.owners[2]!.c('delete', `/me/domestic-help/absences/${a.body.data.id}`);
    expect([someoneElse.status, someoneElse.body.code]).toEqual([404, 'ABSENCE_NOT_FOUND']);
    expect((await owner().c('delete', `/me/domestic-help/absences/${a.body.data.id}`)).status).toBe(204);
    expect((await StaffAttendance.findByPk(a.body.data.id))!.leaveStatus).toBe('CANCELLED');
    const past = await makeLeave(w.sid, 'HELP', help.id, '2026-11-01', '2026-11-02', {
      requestedBy: owner().userId,
    });
    const r = await owner().c('delete', `/me/domestic-help/absences/${past.id}`);
    expect([r.status, r.body.code]).toEqual([409, 'INVALID_STATE']);
  });

  it('BR-20-51/52 review: text rules, moderation, aggregate; delete clears it', async () => {
    const { help } = await makeHelp(w.sid);
    const l = await makeLink(w.sid, help.id, w.units[0]!.id, w.adminId);
    const bad = await owner().c('put', `/me/domestic-help/links/${l.id}/review`, {
      ratingStars: 4,
      reviewText: 'call 98200 11221',
    });
    expect([bad.status, bad.body.code]).toEqual([422, 'REVIEW_TEXT_INVALID']);
    const text = await owner().c('put', `/me/domestic-help/links/${l.id}/review`, {
      ratingStars: 4,
      reviewText: 'Very good cook',
    });
    expect(text.body.data).toEqual({
      linkId: l.id,
      ratingStars: 4,
      reviewText: 'Very good cook',
      reviewStatus: 'PENDING',
    });
    expect(await notifiedUsers('staff.review_pending_moderation')).toContain(w.adminId);
    expect((await DomesticHelp.findByPk(help.id))!.ratingCount).toBe(0);
    const stars = await owner().c('put', `/me/domestic-help/links/${l.id}/review`, { ratingStars: 5 });
    expect(stars.body.data.reviewStatus).toBe('PUBLISHED');
    const h = (await DomesticHelp.findByPk(help.id))!;
    expect([h.ratingAvgX100, h.ratingCount]).toEqual([500, 1]);
    expect((await owner().c('delete', `/me/domestic-help/links/${l.id}/review`)).status).toBe(204);
    expect((await DomesticHelp.findByPk(help.id))!.ratingCount).toBe(0);
    const again = await owner().c('delete', `/me/domestic-help/links/${l.id}/review`);
    expect([again.status, again.body.code]).toEqual([404, 'REVIEW_NOT_FOUND']);
    const young = await makeLink(w.sid, help.id, w.units[1]!.id, w.adminId, { startDate: '2026-11-10' });
    const t = await w.tenantA102.c('put', `/me/domestic-help/links/${young.id}/review`, { ratingStars: 3 });
    expect([t.status, t.body.code]).toEqual([422, 'REVIEW_NOT_ELIGIBLE']);
  });

  it('helps.forUnits (module 25 card) lists ACTIVE links with today state', async () => {
    const { help } = await makeHelp(w.sid, { name: 'Sunita Pawar' });
    const l = await makeLink(w.sid, help.id, w.units[0]!.id, w.adminId);
    await makeLink(w.sid, help.id, w.units[1]!.id, w.adminId, { status: 'PENDING_APPROVAL' });
    expect(await helps.forUnits(w.sid, [w.units[0]!.id, w.units[1]!.id])).toEqual([
      { linkId: l.id, unitId: w.units[0]!.id, name: 'Sunita Pawar', helpType: 'COOK', todayState: 'NOT_YET' },
    ]);
  });
});

describe('20.4 resident routes on a Standard plan', () => {
  beforeEach(async () => {
    await resetStaff();
    await resetRateLimits();
  });
  it('T20-27 PUT review and absences are 402 FEATURE_NOT_IN_PLAN on Standard; the list works', async () => {
    const w = await staffWorld('STANDARD');
    const { help } = await makeHelp(w.sid);
    const l = await makeLink(w.sid, help.id, w.units[0]!.id, w.adminId);
    const r = await w.owners[0]!.c('put', `/me/domestic-help/links/${l.id}/review`, { ratingStars: 5 });
    expect([r.status, r.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
    const a = await w.owners[0]!.c(
      'post',
      `/me/domestic-help/links/${l.id}/absences`,
      { fromDate: '2026-11-18', toDate: '2026-11-18' },
      { headers: idem() },
    );
    expect(a.status).toBe(402);
    const list = await w.owners[0]!.c('get', '/me/domestic-help');
    expect([list.status, list.body.data.items[0].canReview]).toEqual([200, false]);
  });
});
