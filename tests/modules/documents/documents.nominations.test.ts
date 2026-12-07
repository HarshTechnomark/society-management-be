import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditLog, MemberRegisterEntry, Nomination, closeDb } from '../../../src/models';
import { idem } from '../../helpers/access';
import { docWorld, makeFile, makeMemberEntry, resetDocuments, type DocWorld } from '../../helpers/documents';

/** Part 23.3: nominations (8.6, BR-23-43..45); T23-34, masking, revoke, audit privacy, isolation. */
afterAll(closeDb);

let w: DocWorld;
let other: DocWorld;
let e: MemberRegisterEntry;
beforeAll(async () => {
  await resetDocuments();
  w = await docWorld();
  other = await docWorld();
  const o = w.owners[0]!;
  e = await makeMemberEntry(w.sid, o.unitId, o.residentId, {
    name: 'Owner One',
    admissionDate: '2026-02-01',
  });
}, 300_000);

const nominee = (o: Record<string, unknown> = {}) => ({
  nomineeName: 'Priya Sharma',
  relationship: 'SPOUSE',
  nomineeAddress: 'Flat A-101, Documents CHS',
  nomineeMobile: '9876543210',
  sharePercent: 100,
  ...o,
});
const record = (body: Record<string, unknown>, id = e.id, c = w.c) =>
  c('post', `/registers/members/${id}/nominations`, body, { headers: idem() });

describe('BR-23-43 recording a set', () => {
  it('T23-34 totals, guardian and self-nomination rules', async () => {
    const three = (p: number) => [
      nominee({ nomineeName: 'Nominee A', sharePercent: p }),
      nominee({ nomineeName: 'Nominee B', sharePercent: p }),
      nominee({ nomineeName: 'Nominee C', sharePercent: p }),
    ];
    const thirds = await record({ nominationDate: '2026-12-01', nominees: three(33.33) });
    expect([thirds.status, thirds.body.code]).toEqual([422, 'NOMINATION_TOTAL_INVALID']);
    const off = await record({
      nominationDate: '2026-12-01',
      nominees: [
        nominee({ sharePercent: 50 }),
        nominee({ nomineeName: 'Other Person', sharePercent: 49.99 }),
      ],
    });
    expect([off.status, off.body.code]).toEqual([422, 'NOMINATION_TOTAL_INVALID']);
    const minor = await record({
      nominationDate: '2026-12-01',
      nominees: [
        nominee({ relationship: 'SON', nomineeName: 'Young Son', nomineeDateOfBirth: '2010-12-02' }),
      ],
    });
    expect([minor.status, minor.body.code]).toEqual([422, 'GUARDIAN_REQUIRED']);
    const self = await record({
      nominationDate: '2026-12-01',
      nominees: [nominee({ nomineeName: '  owner  ONE ' })],
    });
    expect([self.status, self.body.code]).toEqual([422, 'NOMINEE_IS_MEMBER']);
    const decimals = await record({
      nominationDate: '2026-12-01',
      nominees: [nominee({ sharePercent: 99.999 })],
    });
    expect([decimals.status, decimals.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    const future = await record({ nominationDate: '2026-12-08', nominees: [nominee()] });
    expect([future.status, future.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    const four = await record({
      nominationDate: '2026-12-01',
      nominees: [...three(25), nominee({ nomineeName: 'D', sharePercent: 25 })],
    });
    expect([four.status, four.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    expect(await Nomination.count({ where: { memberEntryId: e.id } })).toBe(0);
  });

  it('a valid set: setNo 1 with an 18-year-old (no guardian needed) and a minor with guardian; a new set supersedes it', async () => {
    const fileId = makeFile(w.sid, { ownerUserId: w.adminId, name: 'form.pdf' });
    const r = await record({
      nominationDate: '2026-12-01',
      witnessName: 'Witness Person',
      formFileId: fileId,
      nominees: [
        nominee({
          nomineeName: 'Adult Child',
          relationship: 'DAUGHTER',
          nomineeDateOfBirth: '2008-12-01',
          sharePercent: 33.34,
        }),
        nominee({
          nomineeName: 'Minor Child',
          relationship: 'SON',
          nomineeDateOfBirth: '2015-05-05',
          guardianName: 'Priya Sharma',
          sharePercent: 33.33,
        }),
        nominee({ sharePercent: 33.33 }),
      ],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      setNo: 1,
      status: 'ACTIVE',
      witnessName: 'Witness Person',
      formFileId: fileId,
    });
    expect(
      r.body.data.nominees.map((n: { seqNo: number; sharePercent: string }) => [n.seqNo, n.sharePercent]),
    ).toEqual([
      [1, '33.34'],
      [2, '33.33'],
      [3, '33.33'],
    ]);
    // 9.3: no nominee names, mobiles or addresses in the audit row
    const a = await AuditLog.findOne({ where: { action: 'documents.nomination.recorded' } });
    const text = JSON.stringify(a);
    expect(text).not.toContain('Priya');
    expect(text).not.toContain('9876543210');
    expect(a!.after).toMatchObject({ memberEntryId: e.id, setNo: 1, nominees: 3 });
    const second = await record({ nominationDate: '2026-12-05', nominees: [nominee()] });
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    expect(second.body.data.setNo).toBe(2);
    const list = await w.c('get', `/registers/members/${e.id}/nominations`);
    expect(list.body.data.map((s: { setNo: number; status: string }) => [s.setNo, s.status])).toEqual([
      [2, 'ACTIVE'],
      [1, 'SUPERSEDED'],
    ]);
    const detail = await w.c('get', `/registers/members/${e.id}`);
    expect(detail.body.data.nomineeNames).toEqual(['Priya Sharma']);
    expect(detail.body.data.nominationSets).toHaveLength(2);
  });

  it('BR-23-45 mobiles: unmasked with residents.contacts.view (chairman), masked for the auditor', async () => {
    const chair = await w.c('get', `/registers/members/${e.id}/nominations`);
    expect(chair.body.data[0].nominees[0].nomineeMobile).toBe('9876543210');
    const aud = await w.auditor.c('get', `/registers/members/${e.id}/nominations`);
    expect(aud.status, JSON.stringify(aud.body)).toBe(200);
    expect(aud.body.data[0].nominees[0].nomineeMobile).toBe('******3210');
    const audDetail = await w.auditor.c('get', `/registers/members/${e.id}`);
    expect(audDetail.body.data.nominationSets[0].nominees[0].nomineeMobile).toBe('******3210');
    const write = await record({ nominationDate: '2026-12-05', nominees: [nominee()] }, e.id, w.auditor.c);
    expect([write.status, write.body.code]).toEqual([403, 'PERMISSION_DENIED']);
  });

  it('revoke: needs a reason; the active set becomes REVOKED; a second revoke is 409; a ceased or nominal entry refuses a set', async () => {
    const short = await w.c('post', `/registers/members/${e.id}/nominations/revoke`, { reason: 'no' });
    expect([short.status, short.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    const r = await w.c('post', `/registers/members/${e.id}/nominations/revoke`, {
      reason: 'Member asked to revoke',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({
      setNo: 2,
      status: 'REVOKED',
      revokedOn: '2026-12-07',
      revokeReason: 'Member asked to revoke',
    });
    const again = await w.c('post', `/registers/members/${e.id}/nominations/revoke`, {
      reason: 'Member asked to revoke',
    });
    expect([again.status, again.body.code]).toEqual([409, 'INVALID_STATE']);
    const o = w.owners[1]!;
    const ceased = await makeMemberEntry(w.sid, o.unitId, o.residentId, { status: 'CEASED' });
    const c = await record({ nominationDate: '2026-12-01', nominees: [nominee()] }, ceased.id);
    expect([c.status, c.body.code]).toEqual([409, 'INVALID_STATE']);
  });

  it('T23-01 another society’s entry is 404 on the nomination routes', async () => {
    const o = other.owners[0]!;
    const x = await makeMemberEntry(other.sid, o.unitId, o.residentId);
    const list = await w.c('get', `/registers/members/${x.id}/nominations`);
    expect([list.status, list.body.code]).toEqual([404, 'NOT_FOUND']);
    const rec = await record({ nominationDate: '2026-12-01', nominees: [nominee()] }, x.id);
    expect([rec.status, rec.body.code]).toEqual([404, 'NOT_FOUND']);
    const rev = await w.c('post', `/registers/members/${x.id}/nominations/revoke`, {
      reason: 'Testing isolation',
    });
    expect([rev.status, rev.body.code]).toEqual([404, 'NOT_FOUND']);
  });
});
