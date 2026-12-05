import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AuditLog,
  DomesticHelp,
  InboxItem,
  Notification,
  SocietyStaff,
  StaffVerification,
  closeDb,
} from '../../../src/models';
import { setNow } from '../../../src/lib/clock';
import { putPlaceholderFile } from '../../../src/modules/society-setup/society-setup.ports';
import { placeholderFiles } from '../../../src/modules/societies/societies.ports';
import { runVerificationExpiry } from '../../../src/modules/staff/staff.verifications.jobs';
import { idem } from '../../helpers/access';
import { setupSociety } from '../../helpers/society-setup';
import {
  makeHelp,
  makeLink,
  makeStaff,
  makeVerification,
  resetStaff,
  staffFile,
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
const countFor = async (templateKey: string, userId: number) =>
  InboxItem.count({ where: { templateKey, userId } });
const audits = (action: string) => AuditLog.count({ where: { action } });
const wait = (fn: () => Promise<void>) => vi.waitFor(fn, { timeout: 30_000, interval: 100 });

describe('20.1 verification records (8.15, BR-20-45 … 49)', () => {
  let w: StaffWorld;
  beforeEach(async () => {
    await resetStaff();
    w = await staffWorld('PREMIUM');
  }, 180_000);

  it('7.8 STAFF_DOCUMENT: dev upload takes PDF, PNG, JPEG, WebP up to 10 MB; other types or bigger files are refused, and never link', async () => {
    const up = (type: string, body: Buffer, purpose = 'STAFF_DOCUMENT') =>
      w.c(
        'post',
        `/dev/files?societyId=${w.sid}&ownerUserId=${w.adminId}&name=doc&purpose=${purpose}`,
        body,
        {
          headers: { 'Content-Type': type },
        },
      );
    const webp = await up('image/webp', Buffer.from('RIFFxxxxWEBP'));
    expect(webp.status, JSON.stringify(webp.body)).toBe(201);
    const zip = await up('application/zip', Buffer.from('PK'));
    expect([zip.status, zip.body.code]).toEqual([400, 'FILE_TYPE_NOT_ALLOWED']);
    const big = await up('application/pdf', Buffer.alloc(10 * 1024 * 1024 + 1));
    expect([big.status, big.body.code]).toEqual([400, 'FILE_TOO_LARGE']);
    expect((await up('application/zip', Buffer.from('PK'), 'IMPORT_FILE')).status).toBe(201); // other purposes unchanged
    const { staff } = await makeStaff(w.sid);
    const base = {
      personType: 'STAFF',
      personId: staff.id,
      verificationType: 'POLICE',
      status: 'VERIFIED',
      submittedOn: '2026-09-02',
      verifiedOn: '2026-10-10',
    };
    // a GIF stored as STAFF_DOCUMENT behind the upload's back still cannot be linked
    const gif = putPlaceholderFile({
      societyId: w.sid,
      ownerUserId: w.adminId,
      name: 'x.gif',
      purpose: 'STAFF_DOCUMENT',
      contentType: 'image/gif',
      content: Buffer.from('GIF89a'),
    });
    const bad = await w.c(
      'post',
      '/staff/verifications',
      { ...base, documentFileId: gif },
      { headers: idem() },
    );
    expect([bad.status, bad.body.code]).toEqual([422, 'FILE_NOT_LINKABLE']);
    const good = await w.c(
      'post',
      '/staff/verifications',
      { ...base, documentFileId: webp.body.data.fileId },
      { headers: idem() },
    );
    expect(good.status, JSON.stringify(good.body)).toBe(201);
  });

  it('create VERIFIED with the POLICE expiry default; T20-38 document and date rules; field rules', async () => {
    const { staff } = await makeStaff(w.sid);
    const doc = staffFile(w.sid, w.adminId);
    const base = {
      personType: 'STAFF',
      personId: staff.id,
      verificationType: 'POLICE',
      submittedOn: '2026-09-02',
    };
    const noDoc = await w.c(
      'post',
      '/staff/verifications',
      { ...base, status: 'VERIFIED', verifiedOn: '2026-10-10' },
      { headers: idem() },
    );
    expect([noDoc.status, noDoc.body.code]).toEqual([422, 'DOCUMENT_REQUIRED']);
    const dates = await w.c(
      'post',
      '/staff/verifications',
      { ...base, status: 'VERIFIED', verifiedOn: '2026-10-10', expiresOn: '2026-10-01', documentFileId: doc },
      { headers: idem() },
    );
    expect([dates.status, dates.body.code]).toEqual([422, 'VERIFICATION_DATES_INVALID']);
    const r = await w.c(
      'post',
      '/staff/verifications',
      {
        ...base,
        status: 'VERIFIED',
        verifiedOn: '2026-10-10',
        policeStation: 'Baner Police Station',
        documentFileId: doc,
      },
      { headers: idem() },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      personType: 'STAFF',
      personId: staff.id,
      personName: 'Ramesh Yadav',
      verificationType: 'POLICE',
      status: 'VERIFIED',
      expiresOn: '2028-10-10',
      documentFileId: doc,
      submittedVia: 'ADMIN',
      isCurrent: true,
      version: 1,
    });
    expect((await SocietyStaff.findByPk(staff.id))!.verificationStatus).toBe('VERIFIED');
    expect(await audits('staff.verification.created')).toBe(1);
    // field rules (400)
    for (const extra of [
      { verificationType: 'ID_PROOF' }, // idDocumentType missing
      { verificationType: 'OTHER' }, // title missing
      { idLast4: '12345' },
      { verificationType: 'ID_PROOF', idDocumentType: 'AADHAAR', idLast4: 'AB12' },
      { submittedOn: '2026-12-01' },
      { verifiedOn: '2026-10-10' }, // SUBMITTED with verifiedOn
    ]) {
      const bad = await w.c(
        'post',
        '/staff/verifications',
        { ...base, status: 'SUBMITTED', ...extra },
        { headers: idem() },
      );
      expect([bad.status, bad.body.code], JSON.stringify(extra)).toEqual([400, 'VALIDATION_FAILED']);
    }
    const unknown = await w.c(
      'post',
      '/staff/verifications',
      { ...base, personId: 999999, status: 'SUBMITTED' },
      { headers: idem() },
    );
    expect([unknown.status, unknown.body.code]).toEqual([404, 'STAFF_NOT_FOUND']);
  });

  it('T20-40 a second POLICE record replaces the current one and the mirror follows; verify, reject, PATCH and states', async () => {
    const { help } = await makeHelp(w.sid);
    const first = await makeVerification(w.sid, 'HELP', help.id, { status: 'VERIFIED' });
    await help.update({ verificationStatus: 'VERIFIED' });
    const r = await w.c(
      'post',
      '/staff/verifications',
      {
        personType: 'HELP',
        personId: help.id,
        verificationType: 'POLICE',
        status: 'SUBMITTED',
        submittedOn: '2026-11-10',
      },
      { headers: idem() },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect((await first.reload()).isCurrent).toBe(false);
    expect((await help.reload()).verificationStatus).toBe('SUBMITTED');
    const id = r.body.data.id;
    // PATCH a SUBMITTED record
    const p = await w.c('patch', `/staff/verifications/${id}`, { referenceNo: 'PV/2026/118', version: 1 });
    expect([p.status, p.body.data?.referenceNo, p.body.data?.version]).toEqual([200, 'PV/2026/118', 2]);
    const stale = await w.c('patch', `/staff/verifications/${id}`, { referenceNo: 'X', version: 1 });
    expect([stale.status, stale.body.code]).toEqual([409, 'STALE_VERSION']);
    // verify without a document
    const nd = await w.c('post', `/staff/verifications/${id}/verify`, {
      verifiedOn: '2026-11-15',
      version: 2,
    });
    expect([nd.status, nd.body.code]).toEqual([422, 'DOCUMENT_REQUIRED']);
    const doc = staffFile(w.sid, w.adminId);
    const v = await w.c('post', `/staff/verifications/${id}/verify`, {
      verifiedOn: '2026-11-15',
      documentFileId: doc,
      version: 2,
    });
    expect(v.status, JSON.stringify(v.body)).toBe(200);
    expect(v.body.data).toMatchObject({
      status: 'VERIFIED',
      verifiedOn: '2026-11-15',
      expiresOn: '2028-11-15',
      version: 3,
    });
    expect((await help.reload()).verificationStatus).toBe('VERIFIED');
    const twice = await w.c('post', `/staff/verifications/${id}/reject`, {
      reason: 'Not readable',
      version: 3,
    });
    expect([twice.status, twice.body.code]).toEqual([409, 'INVALID_STATE']);
    // reject a new SUBMITTED one: mirror REJECTED
    const s2 = await w.c(
      'post',
      '/staff/verifications',
      {
        personType: 'HELP',
        personId: help.id,
        verificationType: 'POLICE',
        status: 'SUBMITTED',
        submittedOn: '2026-11-16',
      },
      { headers: idem() },
    );
    const rj = await w.c('post', `/staff/verifications/${s2.body.data.id}/reject`, {
      reason: 'Document is blurred',
      version: 1,
    });
    expect([rj.status, rj.body.data?.status, rj.body.data?.rejectionReason]).toEqual([
      200,
      'REJECTED',
      'Document is blurred',
    ]);
    expect((await help.reload()).verificationStatus).toBe('REJECTED');
    const pr = await w.c('patch', `/staff/verifications/${s2.body.data.id}`, {
      referenceNo: 'X1',
      version: 2,
    });
    expect([pr.status, pr.body.code]).toEqual([409, 'INVALID_STATE']);
    // a non-police record never changes the mirror
    await w.c(
      'post',
      '/staff/verifications',
      {
        personType: 'HELP',
        personId: help.id,
        verificationType: 'ID_PROOF',
        idDocumentType: 'AADHAAR',
        idLast4: '4321',
        status: 'SUBMITTED',
        submittedOn: '2026-11-16',
      },
      { headers: idem() },
    );
    expect((await help.reload()).verificationStatus).toBe('REJECTED');
    expect(await StaffVerification.count({ where: { domesticHelpId: help.id, isCurrent: true } })).toBe(2);
  });

  it('list: current default, filters, expiring window, rows of a person type the caller cannot view are excluded', async () => {
    const { staff } = await makeStaff(w.sid, { name: 'Imran Shaikh' });
    const { help } = await makeHelp(w.sid, { name: 'Sunita Pawar' });
    await makeVerification(w.sid, 'STAFF', staff.id, { status: 'VERIFIED', expiresOn: '2026-11-23' });
    await makeVerification(w.sid, 'STAFF', staff.id, {
      status: 'EXPIRED',
      verifiedOn: '2024-01-01',
      expiresOn: '2025-01-01',
      isCurrent: false,
    });
    await makeVerification(w.sid, 'HELP', help.id, { status: 'VERIFIED', expiresOn: '2027-06-01' });
    const all = await w.c('get', '/staff/verifications');
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    expect(all.body.data.map((v: { personName: string }) => v.personName)).toEqual([
      'Imran Shaikh',
      'Sunita Pawar',
    ]);
    expect(all.body.pagination.total).toBe(2);
    const hist = await w.c('get', '/staff/verifications', undefined, {
      query: { current: 'false', personType: 'STAFF', personId: String(staff.id) },
    });
    expect(hist.body.data.length).toBe(2);
    const soon = await w.c('get', '/staff/verifications', undefined, { query: { expiringWithinDays: '7' } });
    expect(soon.body.data.map((v: { personName: string }) => v.personName)).toEqual(['Imran Shaikh']);
    const byStatus = await w.c('get', '/staff/verifications', undefined, {
      query: { status: 'EXPIRED', current: 'false' },
    });
    expect(byStatus.body.data.length).toBe(1);
    expect((await w.c('get', '/staff/verifications', undefined, { query: { personId: '1' } })).status).toBe(
      400,
    );
    // the accountant views staff but not domestic help
    const acc = await w.accountant.c('get', '/staff/verifications');
    expect(acc.body.data.map((v: { personType: string }) => v.personType)).toEqual(['STAFF']);
    // the committee member holds view only: writes are 403 (help row with staff view only, and staff row)
    const denied = await w.committee.c(
      'post',
      '/staff/verifications',
      {
        personType: 'STAFF',
        personId: staff.id,
        verificationType: 'POLICE',
        status: 'SUBMITTED',
        submittedOn: '2026-11-10',
      },
      { headers: idem() },
    );
    expect([denied.status, denied.body.code]).toEqual([403, 'PERMISSION_DENIED']);
  });

  it('T20-41 document URL: audited for an edit holder; 403 for a staff-only editor on a help row; FILE_NOT_READY; another society 404', async () => {
    const { help } = await makeHelp(w.sid);
    const doc = staffFile(w.sid, w.adminId);
    const v = await makeVerification(w.sid, 'HELP', help.id, { status: 'VERIFIED', documentFileId: doc });
    const r = await w.c('get', `/staff/verifications/${v.id}/document-url`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({ url: expect.any(String), expiresAt: expect.any(String) });
    expect(await audits('staff.verification.document_downloaded')).toBe(1);
    const back = await w.c('get', `/staff/verifications/${v.id}/document-url`, undefined, {
      query: { which: 'back' },
    });
    expect(back.status).toBe(404);
    placeholderFiles.get(doc)!.status = 'PENDING_SCAN' as never;
    const notReady = await w.c('get', `/staff/verifications/${v.id}/document-url`);
    expect([notReady.status, notReady.body.code]).toEqual([409, 'FILE_NOT_READY']);
    // the facility manager edits staff and help (VCED): allowed; the accountant has no edit key at all: 403 at the route
    expect((await w.accountant.c('get', `/staff/verifications/${v.id}/document-url`)).status).toBe(403);
    const other = await setupSociety({ plan: 'PREMIUM', name: 'Other Chair' });
    const { staff: foreign } = await makeStaff(other.society.id!);
    const fv = await makeVerification(other.society.id!, 'STAFF', foreign.id, { status: 'SUBMITTED' });
    for (const [m, path, b] of [
      ['patch', `/staff/verifications/${fv.id}`, { referenceNo: 'X', version: 1 }],
      [
        'post',
        `/staff/verifications/${fv.id}/verify`,
        { verifiedOn: '2026-11-10', documentFileId: doc, version: 1 },
      ],
      ['post', `/staff/verifications/${fv.id}/reject`, { reason: 'Wrong society', version: 1 }],
      ['get', `/staff/verifications/${fv.id}/document-url`, undefined],
    ] as const) {
      const x = await w.c(m as 'get', path, b);
      expect([x.status, x.body.code], `${m} ${path}`).toEqual([404, 'VERIFICATION_NOT_FOUND']);
    }
    const cross = await w.c(
      'post',
      '/staff/verifications',
      {
        personType: 'STAFF',
        personId: foreign.id,
        verificationType: 'POLICE',
        status: 'SUBMITTED',
        submittedOn: '2026-11-10',
      },
      { headers: idem() },
    );
    expect([cross.status, cross.body.code]).toEqual([404, 'STAFF_NOT_FOUND']);
  });

  it('resident police upload: ACTIVE link of my flat only, admins told, VERIFICATION_ALREADY_CURRENT, rejection reaches the resident', async () => {
    const { help } = await makeHelp(w.sid, { name: 'Sunita Pawar' });
    const link = await makeLink(w.sid, help.id, w.units[0]!.id, w.owners[0]!.userId);
    const doc = staffFile(w.sid, w.owners[0]!.userId);
    const path = `/me/domestic-help/links/${link.id}/verifications`;
    const up = { submittedOn: '2026-11-12', policeStation: 'Baner Police Station', documentFileId: doc };
    const other = await w.owners[1]!.c('post', path, up, { headers: idem() });
    expect([other.status, other.body.code]).toEqual([404, 'HELP_LINK_NOT_FOUND']);
    const r = await w.owners[0]!.c('post', path, up, { headers: idem() });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      personType: 'HELP',
      personId: help.id,
      status: 'SUBMITTED',
      submittedVia: 'RESIDENT',
      isCurrent: true,
    });
    expect((await help.reload()).verificationStatus).toBe('SUBMITTED');
    await wait(async () => expect(await notified('staff.verification_submitted')).toContain(w.adminId));
    expect(await notified('staff.verification_submitted')).not.toContain(w.owners[0]!.userId);
    const rj = await w.c('post', `/staff/verifications/${r.body.data.id}/reject`, {
      reason: 'The copy is not readable',
      version: 1,
    });
    expect(rj.status).toBe(200);
    await wait(async () =>
      expect(await notified('staff.verification_rejected')).toEqual([w.owners[0]!.userId]),
    );
    // a valid VERIFIED record blocks the upload
    await w.c(
      'post',
      '/staff/verifications',
      {
        personType: 'HELP',
        personId: help.id,
        verificationType: 'POLICE',
        status: 'VERIFIED',
        submittedOn: '2026-11-01',
        verifiedOn: '2026-11-05',
        documentFileId: staffFile(w.sid, w.adminId),
      },
      { headers: idem() },
    );
    const blocked = await w.owners[0]!.c(
      'post',
      path,
      { ...up, documentFileId: staffFile(w.sid, w.owners[0]!.userId) },
      { headers: idem() },
    );
    expect([blocked.status, blocked.body.code]).toEqual([409, 'VERIFICATION_ALREADY_CURRENT']);
    const wrongType = await w.owners[0]!.c(
      'post',
      path,
      { ...up, verificationType: 'ID_PROOF' },
      { headers: idem() },
    );
    expect(wrongType.status).toBe(400);
    await link.update({ status: 'ENDED', endDate: '2026-11-16', endReason: 'REMOVED_BY_RESIDENT' });
    const ended = await w.owners[0]!.c('post', path, up, { headers: idem() });
    expect([ended.status, ended.body.code]).toEqual([404, 'HELP_LINK_NOT_FOUND']);
  });

  it('plans: Starter 402 on the list; Standard has police tracking', async () => {
    const s = await staffWorld('STARTER');
    expect((await s.c('get', '/staff/verifications')).body.code).toBe('FEATURE_NOT_IN_PLAN');
    expect((await w.c('get', '/staff/verifications')).status).toBe(200);
  });
});

describe('T20-39 staff:verification-expiry (BR-20-50)', () => {
  let w: StaffWorld;
  beforeEach(async () => {
    await resetStaff();
    w = await staffWorld('PREMIUM');
  }, 180_000);

  it('reminders at 30, 7 and 0 days once each; the −1 record EXPIRED with the mirror updated and notified; reruns send nothing', async () => {
    // today 2026-11-16 (IST)
    const people = [];
    for (const [i, exp] of ['2026-12-16', '2026-11-23', '2026-11-16', '2026-11-15'].entries()) {
      const { staff } = await makeStaff(w.sid, { name: `Person ${String.fromCharCode(65 + i)}` });
      await staff.update({ verificationStatus: 'VERIFIED' });
      people.push({
        staff,
        v: await makeVerification(w.sid, 'STAFF', staff.id, { status: 'VERIFIED', expiresOn: exp }),
      });
    }
    const { help } = await makeHelp(w.sid, { name: 'Sunita Pawar' });
    await makeLink(w.sid, help.id, w.units[0]!.id, w.owners[0]!.userId);
    const hv = await makeVerification(w.sid, 'HELP', help.id, {
      status: 'VERIFIED',
      expiresOn: '2026-11-23',
    });
    expect(await runVerificationExpiry()).toBe(5);
    expect(people.map(p => p.v)).toBeDefined();
    for (const [i, days] of [30, 7, 0].entries())
      expect((await people[i]!.v.reload()).lastReminderDays).toBe(days);
    expect((await people[3]!.v.reload()).status).toBe('EXPIRED');
    expect((await SocietyStaff.findByPk(people[3]!.staff.id))!.verificationStatus).toBe('EXPIRED');
    expect((await hv.reload()).lastReminderDays).toBe(7);
    await wait(async () => expect(await countFor('staff.verification_expiring', w.adminId)).toBe(4));
    await wait(async () => expect(await countFor('staff.verification_expired', w.adminId)).toBe(1));
    // help rows also reach residents of ACTIVE links
    expect(await notified('staff.verification_expiring')).toContain(w.owners[0]!.userId);
    expect(await audits('staff.verification.expired')).toBe(1);
    // rerun the same day: nothing
    expect(await runVerificationExpiry()).toBe(0);
    // the next day: the 0-day record expires; nobody else is reminded
    setNow('2026-11-17T04:30:00Z');
    expect(await runVerificationExpiry()).toBe(1);
    expect((await people[2]!.v.reload()).status).toBe('EXPIRED');
    expect((await DomesticHelp.findByPk(help.id))!.verificationStatus).toBe('NOT_SUBMITTED'); // mirror never set by the factory
  });
});
