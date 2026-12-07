import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { CertificateRequest, Society, closeDb } from '../../../src/models';
import { setDocumentsPorts } from '../../../src/modules/documents/documents.ports';
import { call } from '../../helpers/auth';
import { ensureSystemUser } from '../../helpers/approvals-decide';
import { setSocietyStatus } from '../../helpers/communication';
import { docWorld, makeCertificateRequest, resetDocuments, type DocWorld } from '../../helpers/documents';

/** Part 23.2: public verification `GET /public/certificates/:code/verify` (BR-23-25, D18, T23-24, T23-53). */
afterAll(closeDb);

let w: DocWorld;
let ipSeq = 0;
beforeEach(async () => {
  await resetDocuments();
  await ensureSystemUser();
  w = await docWorld();
});
const ip = () => `10.23.2.${++ipSeq % 250}`;
const verify = (code: string, from = ip()) =>
  call('get', `/public/certificates/${encodeURIComponent(code)}/verify`, undefined, {
    app: 'RESIDENT',
    ip: from,
  });
async function issued(
  o: Partial<{ status: 'ISSUED' | 'REVOKED' | 'APPROVED'; validUntil: string | null }> = {},
) {
  const owner = w.owners[0]!;
  const row = await makeCertificateRequest(w.sid, owner.unitId, owner.residentId, {
    status: o.status ?? 'ISSUED',
    certificateType: 'NO_DUES',
  });
  await row.update({
    validUntil: o.validUntil === undefined ? '2027-01-05' : o.validUntil,
    pdfSha256: 'a'.repeat(64),
  } as never);
  return row;
}

describe('BR-23-25 public verification', () => {
  it('T23-24 a valid code: masked holder, number, type, dates and status; never dues, phone, email, address, full names or details', async () => {
    const row = await issued();
    const r = await verify(row.verifyCode!);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toEqual({
      kind: 'CERTIFICATE',
      societyName: 'Documents CHS',
      certificateNo: row.certificateNo,
      certificateType: 'NO_DUES',
      typeLabel: 'No Dues Certificate',
      unitLabel: w.units[0]!.label,
      holderNameMasked: 'O*** O***',
      issuedOn: '2026-12-07',
      validUntil: '2027-01-05',
      status: 'VALID',
      revokedOn: null,
      pdfSha256: 'a'.repeat(64),
    });
    const text = JSON.stringify(r.body);
    for (const leak of [
      'Owner One',
      'Paise',
      'balance',
      'mobile',
      'email',
      'address',
      'details',
      'requester',
    ])
      expect(text).not.toContain(leak);
    expect(r.headers['cache-control']).toBe('no-store');
  });

  it('T23-22 / T23-24 a revoked certificate shows REVOKED with the date at once; past validUntil shows EXPIRED', async () => {
    const row = await issued();
    const rev = await w.c('post', `/certificate-requests/${row.id}/revoke`, {
      reason: 'Issued in error to the flat',
    });
    expect(rev.status, JSON.stringify(rev.body)).toBe(200);
    const r = await verify(row.verifyCode!);
    expect(r.body.data).toMatchObject({ status: 'REVOKED', revokedOn: '2026-12-07' });
    const old = await makeCertificateRequest(w.sid, w.owners[1]!.unitId, w.owners[1]!.residentId, {
      status: 'ISSUED',
    });
    await old.update({ validUntil: '2026-12-06' } as never);
    expect((await verify(old.verifyCode!)).body.data.status).toBe('EXPIRED');
    await old.update({ validUntil: null } as never);
    expect((await verify(old.verifyCode!)).body.data).toMatchObject({ status: 'VALID', validUntil: null });
  });

  it('D18 unknown, malformed and not-yet-issued codes give the same 404 CERTIFICATE_NOT_FOUND (no 400)', async () => {
    const approved = await issued({ status: 'APPROVED' });
    const bodies: unknown[] = [];
    for (const code of [
      'ZZZZZZZZZZZZZZZZ',
      'abc',
      'A'.repeat(17),
      'AAAA-AAAA-AAAA-A',
      'ÅÅÅÅÅÅÅÅÅÅÅÅÅÅÅÅ',
      approved.verifyCode!,
    ]) {
      const r = await verify(code);
      expect([r.status, r.body.code], code).toEqual([404, 'CERTIFICATE_NOT_FOUND']);
      bodies.push({ ...r.body, requestId: undefined });
    }
    expect(new Set(bodies.map(b => JSON.stringify(b))).size).toBe(1);
  });

  it('T23-24 rate limit: 30 a minute per IP, the 31st → 429; another IP is not affected', async () => {
    const row = await issued();
    const from = '10.99.0.1';
    for (let i = 0; i < 30; i++) expect((await verify(row.verifyCode!, from)).status).toBe(200);
    const r = await verify(row.verifyCode!, from);
    expect([r.status, r.body.code]).toEqual([429, 'RATE_LIMITED']);
    expect((await verify('ZZZZZZZZZZZZZZZZ', from)).status).toBe(429);
    expect((await verify(row.verifyCode!, '10.99.0.2')).status).toBe(200);
  });

  it('SHARE codes go to the 23.3 seam (kind SHARE); without the seam an unknown code is still a 404', async () => {
    const unknown = await verify('SHAREcode0000001');
    expect([unknown.status, unknown.body.code]).toEqual([404, 'CERTIFICATE_NOT_FOUND']);
    const share = {
      kind: 'SHARE' as const,
      societyName: 'Documents CHS',
      certificateNo: 'SHR/000001',
      shareCount: 5,
      unitLabel: 'A-101',
      holderNameMasked: 'O*** O***',
      issuedOn: '2020-04-01',
      status: 'SUPERSEDED' as const,
      pdfSha256: null,
    };
    const seen: string[] = [];
    setDocumentsPorts({
      registers: { verifyShare: async code => (seen.push(code), code === 'SHAREcode0000001' ? share : null) },
    });
    const r = await verify('SHAREcode0000001');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toEqual(share);
    expect((await verify('SHAREcode0000002')).status).toBe(404);
    expect(await verify('bad')).toMatchObject({ status: 404 });
    expect(seen).toEqual(['SHAREcode0000001', 'SHAREcode0000002']); // malformed codes never reach the seam
  });

  it('T23-53 works while the society is suspended or closed (read-only); not after purge', async () => {
    const row = await issued();
    await setSocietyStatus(w.sid, 'SUSPENDED');
    expect((await verify(row.verifyCode!)).status).toBe(200);
    await setSocietyStatus(w.sid, 'CLOSED');
    expect((await verify(row.verifyCode!)).status).toBe(200);
    await Society.update({ purgedAt: new Date('2026-12-07T04:30:00Z') } as never, { where: { id: w.sid } });
    const gone = await verify(row.verifyCode!);
    expect([gone.status, gone.body.code]).toEqual([404, 'CERTIFICATE_NOT_FOUND']);
    expect(await CertificateRequest.count({ where: { id: row.id } })).toBe(1);
  });
});
