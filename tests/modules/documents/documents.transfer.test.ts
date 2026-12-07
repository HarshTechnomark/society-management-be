import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ApprovalRequest,
  AuditLog,
  MemberRegisterEntry,
  Nomination,
  OwnershipTransfer,
  ShareCertificate,
  closeDb,
  sequelize,
} from '../../../src/models';
import { shareCertificates } from '../../../src/modules/documents/documents.public';
import { idem } from '../../helpers/access';
import { requestOf } from '../../helpers/approvals-decide';
import {
  docWorld,
  makeMemberEntry,
  makeNomination,
  makeShareCertificate,
  resetDocuments,
  type DocWorld,
} from '../../helpers/documents';
import { coOwnerOn, inboxOf } from '../../helpers/documents-registers';
import { residentUser } from '../../helpers/residents';

/** Part 23.3: the ownership transfer hand-off `shareCertificates.onOwnershipTransferred` (BR-23-41, BR-23-44); T23-33. */
afterAll(closeDb);

let w: DocWorld;
beforeAll(async () => {
  await resetDocuments();
  w = await docWorld();
}, 300_000);

const transfer = (unitId: number, transferType: string, effectiveDate = '2026-12-07') =>
  OwnershipTransfer.create({
    societyId: w.sid,
    unitId,
    transferType,
    status: 'COMPLETED',
    effectiveDate,
    buyersJson: [],
  } as never);
type Input = Parameters<typeof shareCertificates.onOwnershipTransferred>[1];
const handOff = (input: Input) =>
  sequelize.transaction(t => shareCertificates.onOwnershipTransferred(w.admin, input, t));

describe('BR-23-41 ownership transfer hand-off', () => {
  it('T23-33 SALE: seller ceased (SOLD, day before), nominations revoked, buyers admitted, certificate TRANSFERRED and a TRANSFER draft; twice = same result', async () => {
    const seller = w.owners[0]!;
    const sellerEntry = await makeMemberEntry(w.sid, seller.unitId, seller.residentId, {
      name: 'Owner One',
      admissionDate: '2026-02-01',
    });
    const old = await makeShareCertificate(sellerEntry, { certificateNo: 'SHR/2025-26/000007' });
    await sellerEntry.update({ shareCertificateId: old.id } as never);
    await makeNomination(sellerEntry);
    const b1 = await residentUser(w.society, seller.unitId, { relation: 'CO_OWNER', name: 'Buyer Primary' });
    const b2 = await residentUser(w.society, seller.unitId, { relation: 'CO_OWNER', name: 'Buyer Joint' });
    const tr = await transfer(seller.unitId, 'SALE');
    const input: Input = {
      transferId: tr.id!,
      unitId: seller.unitId,
      effectiveDate: '2026-12-07',
      transferType: 'SALE',
      sellerResidentIds: [seller.residentId],
      buyers: [
        { residentId: b2.resident.id!, isPrimary: false },
        { residentId: b1.resident.id!, isPrimary: true },
      ],
    };
    const out = await handOff(input);
    expect(out.registerEntryIds).toHaveLength(2);
    await sellerEntry.reload();
    expect(sellerEntry).toMatchObject({ status: 'CEASED', ceasedOn: '2026-12-06', cessationReason: 'SOLD' });
    expect(
      (await Nomination.findAll({ where: { memberEntryId: sellerEntry.id } })).map(n => n.status),
    ).toEqual(['REVOKED']);
    const admitted = await MemberRegisterEntry.findAll({
      where: { id: out.registerEntryIds },
      order: [['id', 'ASC']],
    });
    expect(
      admitted.map(e => [
        e.memberName,
        e.memberClass,
        e.sourceType,
        e.ownershipTransferId,
        e.admissionDate,
        e.sharesHeld,
        e.shareNoFrom,
      ]),
    ).toEqual([
      ['Buyer Primary', 'ORDINARY', 'TRANSFER', tr.id, '2026-12-07', 5, 1],
      ['Buyer Joint', 'JOINT', 'TRANSFER', tr.id, '2026-12-07', 0, null],
    ]);
    await old.reload();
    expect(old).toMatchObject({ status: 'TRANSFERRED', transferredOn: '2026-12-07' });
    expect(old.endorsementText).toBe(
      `Transferred to Buyer Primary and Buyer Joint on 2026-12-07 (transfer ${tr.id})`,
    );
    const draft = (await ShareCertificate.findByPk(out.shareCertificateId!))!;
    expect(draft).toMatchObject({
      certificateType: 'TRANSFER',
      status: 'DRAFT',
      previousCertificateId: old.id,
      ownershipTransferId: tr.id,
      holderNames: 'Buyer Primary and Buyer Joint',
      shareNoFrom: old.shareNoFrom,
      shareNoTo: old.shareNoTo,
    });
    for (const action of [
      'documents.register.admitted',
      'documents.register.ceased',
      'documents.share_certificate.transferred',
    ])
      expect(
        (await AuditLog.findAll({ where: { action } })).every(a =>
          JSON.stringify(a.after).includes(`"ownershipTransferId":${tr.id}`),
        ),
        action,
      ).toBe(true);
    expect((await inboxOf(w.secretary.userId, 'registers.transfer_pending_certificate')).length).toBe(1);
    expect((await inboxOf(b1.user.id, 'registers.member_admitted')).length).toBe(1);
    expect((await inboxOf(b2.user.id, 'registers.member_admitted')).length).toBe(1);
    // idempotent per transferId
    const counts = async () => [
      await MemberRegisterEntry.count(),
      await ShareCertificate.count(),
      await AuditLog.count(),
    ];
    const before = await counts();
    expect(await handOff(input)).toEqual(out);
    expect(await counts()).toEqual(before);
    // the buyers can submit the draft: the TRANSFER keeps the numbers of the certificate it replaces
    const s = await w.c('post', `/share-certificates/${draft.id}/submit`, { version: draft.version });
    expect(s.status, JSON.stringify(s.body)).toBe(200);
  });

  it('INHERITANCE with a continuing co-owner: DECEASED, nominations EFFECTED and reviewed; the co-owner promoted; a pending certificate cancelled with its approval', async () => {
    const dead = w.owners[1]!;
    const deadEntry = await makeMemberEntry(w.sid, dead.unitId, dead.residentId, {
      name: 'Owner Two',
      registerNo: 500,
      shares: null,
      admissionDate: '2026-02-01',
    });
    const co = await coOwnerOn(w, 1, 'Heir Co Owner');
    const coEntry = await makeMemberEntry(w.sid, dead.unitId, co.residentId, {
      memberClass: 'JOINT',
      registerNo: 501,
      name: 'Heir Co Owner',
      admissionDate: '2026-02-01',
    });
    await makeNomination(deadEntry, { nominees: 2 });
    const draft = await w.c('post', '/share-certificates', { unitId: dead.unitId }, { headers: idem() });
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    await w.c('post', `/share-certificates/${draft.body.data.id}/submit`, { version: 1 });
    const approval = await requestOf('SHARE_CERTIFICATE_ACTION', draft.body.data.id);
    expect(approval!.status).toBe('PENDING');
    const tr = await transfer(dead.unitId, 'INHERITANCE', '2026-12-05');
    const out = await handOff({
      transferId: tr.id!,
      unitId: dead.unitId,
      effectiveDate: '2026-12-05',
      transferType: 'INHERITANCE',
      sellerResidentIds: [dead.residentId, co.residentId],
      buyers: [{ residentId: co.residentId, isPrimary: true }],
    });
    expect(out.registerEntryIds).toEqual([]); // nobody new: the co-owner continues
    await deadEntry.reload();
    expect(deadEntry).toMatchObject({
      status: 'CEASED',
      ceasedOn: '2026-12-04',
      cessationReason: 'DECEASED',
    });
    expect(
      (await Nomination.findAll({ where: { memberEntryId: deadEntry.id } })).map(n => [
        n.status,
        n.effectedOn,
      ]),
    ).toEqual([
      ['EFFECTED', '2026-12-05'],
      ['EFFECTED', '2026-12-05'],
    ]);
    await coEntry.reload();
    expect(coEntry).toMatchObject({ status: 'ACTIVE', memberClass: 'ORDINARY' });
    const pending = (await ShareCertificate.findByPk(draft.body.data.id))!;
    expect(pending).toMatchObject({
      status: 'CANCELLED',
      cancelReason: 'Superseded by ownership transfer',
      approvalRequestId: null,
    });
    expect((await ApprovalRequest.findByPk(approval!.id))!.status).toBe('CANCELLED');
    const fresh = (await ShareCertificate.findByPk(out.shareCertificateId!))!;
    expect(fresh).toMatchObject({
      certificateType: 'ORIGINAL',
      status: 'DRAFT',
      holderNames: 'Heir Co Owner',
      shareNoFrom: pending.shareNoFrom,
      ownershipTransferId: tr.id,
    });
    expect((await inboxOf(w.secretary.userId, 'registers.nomination_review')).length).toBe(1);
  });

  it('no certificate: none created; a seller admitted on the effective date ceases on that date (never before admission)', async () => {
    const seller = w.owners[2]!;
    const e = await makeMemberEntry(w.sid, seller.unitId, seller.residentId, {
      shares: null,
      registerNo: 700,
      admissionDate: '2026-12-07',
    });
    const buyer = await residentUser(w.society, seller.unitId, {
      relation: 'CO_OWNER',
      name: 'Gift Receiver',
    });
    const tr = await transfer(seller.unitId, 'GIFT');
    const out = await handOff({
      transferId: tr.id!,
      unitId: seller.unitId,
      effectiveDate: '2026-12-07',
      transferType: 'GIFT',
      sellerResidentIds: [seller.residentId],
      buyers: [{ residentId: buyer.resident.id!, isPrimary: true }],
    });
    expect(out.shareCertificateId).toBeNull();
    expect(out.registerEntryIds).toHaveLength(1);
    await e.reload();
    expect(e).toMatchObject({ ceasedOn: '2026-12-07', cessationReason: 'TRANSFERRED' });
    expect(await shareCertificates.currentForUnit(w.sid, seller.unitId)).toBeNull();
  });
});
