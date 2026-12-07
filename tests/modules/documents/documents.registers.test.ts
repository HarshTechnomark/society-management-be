import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditLog, DocumentJob, MemberRegisterEntry, Nomination, closeDb } from '../../../src/models';
import { drainQueues } from '../../../src/lib/queue';
import { placeholderFiles } from '../../../src/modules/societies/societies.ports';
import { idem } from '../../helpers/access';
import {
  docWorld,
  makeMemberEntry,
  makeNomination,
  makeShareCertificate,
  resetDocuments,
  type DocWorld,
} from '../../helpers/documents';
import { coOwnerOn, freshAuth, inboxOf, staleAuth, tenantOn } from '../../helpers/documents-registers';

/** Part 23.3: member register (8.6, BR-23-32..36), exports, my membership; T23-25..30, T23-35, tenant isolation (T23-01). */
afterAll(closeDb);

const audits = (action: string, entityId?: number) =>
  AuditLog.count({ where: { action, ...(entityId ? { entityId: String(entityId) } : {}) } });

let w: DocWorld;
let other: DocWorld;
beforeAll(async () => {
  await resetDocuments();
  w = await docWorld();
  other = await docWorld();
}, 300_000);

const admit = (body: Record<string, unknown>, c = w.c) =>
  c('post', '/registers/members', body, { headers: idem() });

describe('BR-23-32 admission', () => {
  it('T23-25 admit an ordinary member: 201 with registerNo, sourceType MANUAL, default address; a second ordinary is 409', async () => {
    const o = w.owners[0]!;
    const r = await admit({
      unitId: o.unitId,
      residentId: o.residentId,
      memberClass: 'ORDINARY',
      admissionDate: '2026-02-01',
      occupation: 'Engineer',
      sharesHeld: 5,
      shareNoFrom: 1,
      shareNoTo: 5,
      amountPaidPaise: 25_000,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      registerNo: 1,
      status: 'ACTIVE',
      sourceType: 'MANUAL',
      memberName: 'Owner One',
      memberClass: 'ORDINARY',
      admissionDate: '2026-02-01',
      entryDate: '2026-12-07',
      sharesHeld: 5,
      shareNoFrom: 1,
      shareNoTo: 5,
      unitLabel: w.units[0]!.label,
      nominationSets: [],
      nomineeNames: [],
      version: 1,
    });
    expect(r.body.data.address).toContain(`Flat ${w.units[0]!.label}`);
    expect(await audits('documents.register.admitted', r.body.data.id)).toBe(1);
    const co = await coOwnerOn(w, 0, 'Second Owner');
    const second = await admit({
      unitId: o.unitId,
      residentId: co.residentId,
      memberClass: 'ORDINARY',
      admissionDate: '2026-02-01',
    });
    expect([second.status, second.body.code]).toEqual([409, 'ORDINARY_MEMBER_EXISTS']);
    const again = await admit({
      unitId: o.unitId,
      residentId: o.residentId,
      memberClass: 'JOINT',
      admissionDate: '2026-02-01',
    });
    expect([again.status, again.body.code]).toEqual([409, 'MEMBER_ALREADY_ACTIVE']);
    const joint = await admit({
      unitId: o.unitId,
      residentId: co.residentId,
      memberClass: 'JOINT',
      admissionDate: '2026-03-01',
    });
    expect(joint.status, JSON.stringify(joint.body)).toBe(201);
    expect(joint.body.data.registerNo).toBe(2);
  });

  it('T23-26 link rules: NOMINAL without a tenant link, JOINT without an owner link, a date before the link → 422 MEMBER_LINK_REQUIRED', async () => {
    const o = w.owners[1]!;
    const nominal = await admit({
      unitId: o.unitId,
      residentId: o.residentId,
      memberClass: 'NOMINAL',
      admissionDate: '2026-02-01',
    });
    expect([nominal.status, nominal.body.code]).toEqual([422, 'MEMBER_LINK_REQUIRED']);
    const stranger = await admit({
      unitId: o.unitId,
      residentId: w.owners[2]!.residentId,
      memberClass: 'JOINT',
      admissionDate: '2026-02-01',
    });
    expect([stranger.status, stranger.body.code]).toEqual([422, 'MEMBER_LINK_REQUIRED']);
    const early = await admit({
      unitId: o.unitId,
      residentId: o.residentId,
      memberClass: 'ORDINARY',
      admissionDate: '2025-12-31',
    });
    expect([early.status, early.body.code]).toEqual([422, 'MEMBER_LINK_REQUIRED']);
    const tenant = await tenantOn(w, 1);
    const ok = await admit({
      unitId: o.unitId,
      residentId: tenant.residentId,
      memberClass: 'NOMINAL',
      admissionDate: '2026-02-01',
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.data).toMatchObject({ memberClass: 'NOMINAL', sharesHeld: 0, shareNoFrom: null });
  });

  it('validation: future dates, entry before admission, shares on a joint member, unknown resident', async () => {
    const o = w.owners[2]!;
    const future = await admit({
      unitId: o.unitId,
      residentId: o.residentId,
      memberClass: 'ORDINARY',
      admissionDate: '2026-12-08',
    });
    expect([future.status, future.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    const entry = await admit({
      unitId: o.unitId,
      residentId: o.residentId,
      memberClass: 'ORDINARY',
      admissionDate: '2026-03-01',
      entryDate: '2026-02-01',
    });
    expect([entry.status, entry.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    const shares = await admit({
      unitId: o.unitId,
      residentId: o.residentId,
      memberClass: 'JOINT',
      admissionDate: '2026-03-01',
      sharesHeld: 5,
    });
    expect([shares.status, shares.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    const range = await admit({
      unitId: o.unitId,
      residentId: o.residentId,
      memberClass: 'ORDINARY',
      admissionDate: '2026-03-01',
      sharesHeld: 5,
      shareNoFrom: 1,
      shareNoTo: 4,
    });
    expect([range.status, range.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    const ghost = await admit({
      unitId: o.unitId,
      residentId: 99_999_999,
      memberClass: 'ORDINARY',
      admissionDate: '2026-03-01',
    });
    expect(ghost.status).toBe(404);
    const foreignUnit = await admit({
      unitId: other.owners[0]!.unitId,
      residentId: o.residentId,
      memberClass: 'ORDINARY',
      admissionDate: '2026-03-01',
    });
    expect(foreignUnit.status).toBe(404);
  });
});

describe('BR-23-33 / 34 correction and cessation', () => {
  it('T23-27 PATCH: a disallowed field is 400; allowed fields audit before/after; a stale version is 409', async () => {
    const e = await MemberRegisterEntry.findOne({ where: { societyId: w.sid, registerNo: 1 } });
    const badKey = await w.c('patch', `/registers/members/${e!.id}`, {
      version: 1,
      memberName: 'Someone Else',
    });
    expect([badKey.status, badKey.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    const ok = await w.c('patch', `/registers/members/${e!.id}`, {
      version: 1,
      occupation: 'Architect',
      entranceFeePaise: 10_000,
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data).toMatchObject({ occupation: 'Architect', entranceFeePaise: 10_000, version: 2 });
    const a = await AuditLog.findOne({
      where: { action: 'documents.register.updated', entityId: String(e!.id) },
    });
    expect(a!.before).toEqual({ occupation: 'Engineer', entranceFeePaise: 0 });
    expect(a!.after).toEqual({ occupation: 'Architect', entranceFeePaise: 10_000 });
    const stale = await w.c('patch', `/registers/members/${e!.id}`, { version: 1, notes: 'Old version' });
    expect([stale.status, stale.body.code]).toEqual([409, 'STALE_VERSION']);
  });

  it('T23-28 ceasing the ordinary member with a joint member needs promoteEntryId; the joint takes the shares; nominations revoked; step-up', async () => {
    const ord = (await MemberRegisterEntry.findOne({ where: { societyId: w.sid, registerNo: 1 } }))!;
    const joint = (await MemberRegisterEntry.findOne({ where: { societyId: w.sid, registerNo: 2 } }))!;
    await makeNomination(ord, { nominees: 2 });
    const body = { version: ord.version, ceasedOn: '2026-12-01', cessationReason: 'SOLD' };
    const missing = await w.c('post', `/registers/members/${ord.id}/cease`, body);
    expect([missing.status, missing.body.code]).toEqual([422, 'PRIMARY_MEMBER_REQUIRED']);
    const far = await w.c('post', `/registers/members/${ord.id}/cease`, {
      ...body,
      ceasedOn: '2027-01-07',
      promoteEntryId: joint.id,
    });
    expect([far.status, far.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    const before = await w.c('post', `/registers/members/${ord.id}/cease`, {
      ...body,
      ceasedOn: '2026-01-31',
      promoteEntryId: joint.id,
    });
    expect([before.status, before.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    await staleAuth(w.adminId);
    const noStep = await w.c('post', `/registers/members/${ord.id}/cease`, {
      ...body,
      promoteEntryId: joint.id,
    });
    expect([noStep.status, noStep.body.code]).toEqual([401, 'REAUTH_REQUIRED']);
    await freshAuth(w.adminId);
    const ok = await w.c('post', `/registers/members/${ord.id}/cease`, { ...body, promoteEntryId: joint.id });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data.ceased).toMatchObject({
      status: 'CEASED',
      ceasedOn: '2026-12-01',
      cessationReason: 'SOLD',
    });
    expect(ok.body.data.promoted).toMatchObject({
      id: joint.id,
      memberClass: 'ORDINARY',
      sharesHeld: 5,
      shareNoFrom: 1,
      shareNoTo: 5,
      amountPaidPaise: 25_000,
    });
    const noms = await Nomination.findAll({ where: { memberEntryId: ord.id } });
    expect(noms.map(n => [n.status, n.revokeReason])).toEqual([
      ['REVOKED', 'Member ceased'],
      ['REVOKED', 'Member ceased'],
    ]);
    expect(await audits('documents.register.ceased', ord.id)).toBe(1);
    expect(await audits('documents.nomination.revoked')).toBe(1);
    const twice = await w.c('post', `/registers/members/${ord.id}/cease`, {
      ...body,
      version: ok.body.data.ceased.version,
    });
    expect([twice.status, twice.body.code]).toEqual([409, 'INVALID_STATE']);
  });

  it('BR-23-34 a DECEASED member keeps the ACTIVE nomination (for the transfer)', async () => {
    const o = w.owners[2]!;
    const e = await makeMemberEntry(w.sid, o.unitId, o.residentId, {
      registerNo: 900,
      admissionDate: '2026-02-01',
    });
    await makeNomination(e);
    const r = await w.c('post', `/registers/members/${e.id}/cease`, {
      version: 1,
      ceasedOn: '2026-12-05',
      cessationReason: 'DECEASED',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await Nomination.findAll({ where: { memberEntryId: e.id } })).map(n => n.status)).toEqual([
      'ACTIVE',
    ]);
  });
});

describe('BR-23-35 import', () => {
  it('T23-29 dry run lists the bad row; the real run with an error is 422 IMPORT_INVALID and writes nothing; a clean run imports', async () => {
    const s = await docWorld();
    const [a, b, c] = s.owners;
    const rows = [
      {
        unitLabel: s.units[0]!.label,
        residentName: 'Owner One',
        memberClass: 'ORDINARY',
        admissionDate: '2026-01-15',
        registerNo: 10,
      },
      { unitId: b!.unitId, residentId: b!.residentId, memberClass: 'ORDINARY', admissionDate: '2026-01-15' },
      { unitId: c!.unitId, residentId: c!.residentId, memberClass: 'ORDINARY', admissionDate: '2025-06-01' }, // before the link
      { unitId: a!.unitId, residentName: 'Nobody Here', memberClass: 'JOINT', admissionDate: '2026-01-15' },
    ];
    const dry = await s.c('post', '/registers/members/import', { dryRun: true, rows });
    expect(dry.status, JSON.stringify(dry.body)).toBe(200);
    expect(dry.body.data).toMatchObject({ valid: 2, invalid: 2 });
    expect(dry.body.data.errors.map((e: { row: number; code: string }) => [e.row, e.code])).toEqual([
      [3, 'MEMBER_LINK_REQUIRED'],
      [4, 'NOT_FOUND'],
    ]);
    const real = await s.c('post', '/registers/members/import', { dryRun: false, rows });
    expect([real.status, real.body.code]).toEqual([422, 'IMPORT_INVALID']);
    expect(real.body.errors[0]).toMatchObject({ row: 3, code: 'MEMBER_LINK_REQUIRED' });
    expect(await MemberRegisterEntry.count({ where: { societyId: s.sid } })).toBe(0);
    const good = await s.c('post', '/registers/members/import', { dryRun: false, rows: rows.slice(0, 2) });
    expect(good.status, JSON.stringify(good.body)).toBe(201);
    expect(good.body.data.imported).toBe(2);
    const list = await MemberRegisterEntry.findAll({
      where: { societyId: s.sid },
      order: [['registerNo', 'ASC']],
    });
    expect(list.map(e => [e.registerNo, e.sourceType])).toEqual([
      [10, 'IMPORT'],
      [11, 'IMPORT'],
    ]);
    const dupNo = await s.c('post', '/registers/members/import', {
      dryRun: true,
      rows: [
        {
          unitId: c!.unitId,
          residentId: c!.residentId,
          memberClass: 'ORDINARY',
          admissionDate: '2026-01-15',
          registerNo: 10,
        },
      ],
    });
    expect(dupNo.body.data.errors[0]).toMatchObject({ field: 'registerNo', code: 'REGISTER_NO_TAKEN' });
    // a bad class or date is an error of its row, not a 400 for the whole file
    const badRows = [
      { unitId: c!.unitId, residentId: c!.residentId, memberClass: 'XYZ', admissionDate: '2026-01-15' },
      { unitId: c!.unitId, residentId: c!.residentId, memberClass: 'ORDINARY', admissionDate: '31-02-2026' },
      { unitId: c!.unitId, residentId: c!.residentId, memberClass: 'ORDINARY', admissionDate: '2026-02-31' },
    ];
    const bad = await s.c('post', '/registers/members/import', { dryRun: true, rows: badRows });
    expect(bad.status, JSON.stringify(bad.body)).toBe(200);
    expect(bad.body.data).toMatchObject({ valid: 0, invalid: 3 });
    expect(bad.body.data.errors.map((e: any) => [e.row, e.field, e.code, e.message])).toEqual([
      [1, 'memberClass', 'VALIDATION_FAILED', 'Use ORDINARY, JOINT or NOMINAL'],
      [2, 'admissionDate', 'VALIDATION_FAILED', 'Use YYYY-MM-DD'],
      [3, 'admissionDate', 'VALIDATION_FAILED', 'Not a real date'],
    ]);
    const badReal = await s.c('post', '/registers/members/import', { dryRun: false, rows: badRows });
    expect([badReal.status, badReal.body.code]).toEqual([422, 'IMPORT_INVALID']);
    expect(badReal.body.errors[0]).toMatchObject({ row: 1, field: 'rows.1.memberClass' });
    const tooMany = await s.c('post', '/registers/members/import', {
      dryRun: true,
      rows: Array(201).fill(rows[1]),
    });
    expect([tooMany.status, tooMany.body.code]).toEqual([400, 'VALIDATION_FAILED']);
  });
});

describe('BR-23-36 list, as-on and exports', () => {
  it('T23-30 "as on" a past date lists entries admitted before and not ceased by then; filters and search', async () => {
    const asOn = await w.c('get', '/registers/members', undefined, { query: { asOn: '2026-02-15' } });
    expect(asOn.status, JSON.stringify(asOn.body)).toBe(200);
    expect(asOn.body.data.map((e: { registerNo: number }) => e.registerNo)).toEqual([1, 3, 900]);
    const now = await w.c('get', '/registers/members', undefined, { query: { asOn: '2026-12-06' } });
    expect(now.body.data.map((e: { registerNo: number }) => e.registerNo)).toEqual([2, 3]);
    const ceased = await w.c('get', '/registers/members', undefined, { query: { status: 'CEASED' } });
    expect(ceased.body.data.map((e: { registerNo: number }) => e.registerNo)).toEqual([1, 900]);
    const q = await w.c('get', '/registers/members', undefined, { query: { q: 'Second' } });
    expect(q.body.data.map((e: { memberName: string }) => e.memberName)).toEqual(['Second Owner']);
    const byName = await w.c('get', '/registers/members', undefined, {
      query: { sortBy: 'memberName', sortOrder: 'desc', limit: '2' },
    });
    expect(byName.body.pagination).toMatchObject({ page: 1, limit: 2, total: 4, totalPages: 2 });
  });

  it('T23-35 export: step-up, requester only, READY with a 5-minute link, no mobiles, notification; 11th in an hour is 429', async () => {
    const aud = w.auditor;
    await staleAuth(aud.userId);
    const noStep = await aud.c(
      'post',
      '/registers/exports',
      { register: 'MEMBERS', format: 'CSV' },
      { headers: idem() },
    );
    expect([noStep.status, noStep.body.code]).toEqual([401, 'REAUTH_REQUIRED']);
    await freshAuth(aud.userId);
    const r = await aud.c(
      'post',
      '/registers/exports',
      { register: 'MEMBERS', format: 'CSV' },
      { headers: idem() },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    expect(r.body.data).toMatchObject({ register: 'MEMBERS', format: 'CSV', status: 'QUEUED', url: null });
    await drainQueues();
    const st = await aud.c('get', `/registers/exports/${r.body.data.id}`);
    expect(st.status, JSON.stringify(st.body)).toBe(200);
    expect(st.body.data.status).toBe('READY');
    expect(st.body.data.url).toBeTruthy();
    const job = (await DocumentJob.findByPk(r.body.data.id))!;
    const content = placeholderFiles.get(Number(job.fileId))!.content!.toString();
    expect(content).toContain('Second Owner');
    expect(content).not.toMatch(/[6-9]\d{9}/);
    expect(await audits('documents.register.exported', r.body.data.id)).toBe(1);
    expect((await inboxOf(aud.userId, 'registers.export_ready')).length).toBe(1);
    const notMine = await w.c('get', `/registers/exports/${r.body.data.id}`);
    expect([notMine.status, notMine.body.code]).toEqual([404, 'NOT_FOUND']);
    const treasurer = await w.treasurer.c(
      'post',
      '/registers/exports',
      { register: 'SHARES', format: 'PDF' },
      { headers: idem() },
    );
    expect([treasurer.status, treasurer.body.code]).toEqual([403, 'PERMISSION_DENIED']);
    for (const register of ['SHARES', 'NOMINATIONS']) {
      const x = await aud.c(
        'post',
        '/registers/exports',
        { register, format: 'XLSX', asOn: '2026-12-01' },
        { headers: idem() },
      );
      expect(x.status).toBe(202);
    }
    await drainQueues();
    expect(await DocumentJob.count({ where: { societyId: w.sid, status: 'READY' } })).toBe(3);
    let last = 0;
    for (let i = 0; i < 8; i++)
      last = (
        await aud.c('post', '/registers/exports', { register: 'MEMBERS', format: 'CSV' }, { headers: idem() })
      ).status;
    expect(last).toBe(429);
  });
});

describe('8.7 my membership, permissions and isolation', () => {
  it('GET /me/membership: owned flats with entry, ISSUED certificate and nominations; tenants see nothing', async () => {
    const o = w.owners[1]!;
    const e = await makeMemberEntry(w.sid, o.unitId, o.residentId, {
      registerNo: 950,
      name: 'Owner Two',
      admissionDate: '2026-02-01',
    });
    const c = await makeShareCertificate(e, { from: 41 });
    await e.update({ shareCertificateId: c.id } as never);
    await makeNomination(e, { nominees: 3 });
    const r = await o.c('get', '/me/membership');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.units).toEqual([
      {
        unitId: o.unitId,
        unitLabel: w.units[1]!.label,
        entry: expect.objectContaining({
          id: e.id,
          registerNo: 950,
          memberClass: 'ORDINARY',
          status: 'ACTIVE',
        }),
        shareCertificate: expect.objectContaining({
          id: c.id,
          certificateType: 'ORIGINAL',
          shareNoFrom: 41,
          pdfReady: false,
        }),
        nominationsCount: 3,
        activeNominationSetNo: 1,
      },
    ]);
    const tenant = await tenantOn(w, 2, 'Other Tenant');
    const t = await tenant.c('get', '/me/membership');
    expect(t.status).toBe(200);
    expect(t.body.data.units).toEqual([]);
  });

  it('permissions: residents and view-only members are refused writes (403)', async () => {
    const o = w.owners[0]!;
    expect((await o.c('get', '/registers/members')).status).toBe(403);
    const tr = await w.treasurer.c('get', '/registers/members');
    expect(tr.status).toBe(200);
    const write = await admit(
      { unitId: o.unitId, residentId: o.residentId, memberClass: 'JOINT', admissionDate: '2026-02-01' },
      w.treasurer.c,
    );
    expect([write.status, write.body.code]).toEqual([403, 'PERMISSION_DENIED']);
  });

  it('T23-01 another society’s register entry and export are 404 on every id route', async () => {
    const o = other.owners[0]!;
    const e = await makeMemberEntry(other.sid, o.unitId, o.residentId);
    const job = await DocumentJob.create({
      societyId: other.sid,
      kind: 'REGISTER_EXPORT',
      params: { register: 'MEMBERS', format: 'CSV' },
      status: 'QUEUED',
      requestedBy: w.adminId,
    } as never);
    const calls: [string, string, unknown?][] = [
      ['get', `/registers/members/${e.id}`],
      ['patch', `/registers/members/${e.id}`, { version: 1, notes: 'Hello there' }],
      [
        'post',
        `/registers/members/${e.id}/cease`,
        { version: 1, ceasedOn: '2026-12-01', cessationReason: 'SOLD' },
      ],
      ['get', `/registers/members/${e.id}/nominations`],
      ['get', `/registers/exports/${job.id}`],
    ];
    for (const [m, p, body] of calls) {
      const r = await w.c(m as never, p, body);
      expect([p, r.status, r.body.code]).toEqual([p, 404, 'NOT_FOUND']);
    }
  });
});
