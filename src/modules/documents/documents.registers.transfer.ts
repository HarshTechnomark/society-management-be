import type { Transaction } from 'sequelize';
import { MemberRegisterEntry, ShareCertificate, Resident } from '../../models';
import type { Ctx } from '../../types/context';
import { cancel as cancelApproval, lockOpenForEntity } from '../approvals/approvals.public';
import { units } from '../society-setup/society-setup.public';
import { addDays, dayLabel } from './documents.calc';
import {
  APPROVAL_TYPE,
  AUDIT,
  ENTITY,
  NOTIFY,
  TRANSFER_CESSATION,
  type ShareHolder,
} from './documents.constants';
import {
  activeEntriesOf,
  bump,
  holderNamesOf,
  holderOrder,
  lockSociety,
  settleNominations,
  unitLabelOf,
  ymdOf,
} from './documents.registers.core';
import {
  admitForTransfer,
  ceaseEntry,
  demoteEntry,
  promoteEntry,
  sharesOf,
  type SharesOf,
} from './documents.registers.service';
import { auditDoc, notifyAfterCommit, societyIdOf, userIdOf } from './documents.shared';

/**
 * BR-23-41 `shareCertificates.onOwnershipTransferred` (module 09 calls it inside its completion transaction, after the buyer links exist).
 * Idempotent per `transferId`: rows carrying the transfer id mean the hand-off already ran. Order: cease sellers (nominations BR-23-44),
 * admit / promote buyers, then endorse the certificate and draft its successor. Audits carry `ownershipTransferId`; the Secretary and the
 * new members are notified after commit.
 */
export interface TransferInput {
  transferId: number;
  unitId: number;
  effectiveDate: string;
  transferType: string;
  sellerResidentIds: number[];
  buyers: { residentId: number; isPrimary: boolean }[];
}
export interface TransferResult {
  registerEntryIds: number[];
  shareCertificateId: number | null;
}

async function existing(
  societyId: number,
  transferId: number,
  t: Transaction,
): Promise<TransferResult | null> {
  const entries = await MemberRegisterEntry.findAll({
    where: { societyId, ownershipTransferId: transferId },
    attributes: ['id'],
    order: [['id', 'ASC']],
    transaction: t,
  });
  const cert = await ShareCertificate.findOne({
    where: { societyId, ownershipTransferId: transferId },
    attributes: ['id'],
    order: [['id', 'DESC']],
    transaction: t,
  });
  if (!entries.length && !cert) return null;
  return {
    registerEntryIds: entries.map(e => Number(e.id)),
    shareCertificateId: cert ? Number(cert.id) : null,
  };
}

export async function onOwnershipTransferred(
  ctx: Ctx,
  input: TransferInput,
  t: Transaction,
): Promise<TransferResult> {
  const societyId = societyIdOf(ctx);
  // 1. lock order: unit (module 09 already holds it; re-locking in the same transaction is a no-op), society, our rows
  await units.lockActive(societyId, input.unitId, t);
  await lockSociety(societyId, t);
  const done = await existing(societyId, input.transferId, t);
  if (done) return done;

  const buyerIds = new Set(input.buyers.map(b => b.residentId));
  const primary = input.buyers.find(b => b.isPrimary) ?? input.buyers[0];
  const reason = TRANSFER_CESSATION[input.transferType] ?? 'TRANSFERRED';
  const active = await activeEntriesOf(societyId, input.unitId, t);
  const unitLabel = await unitLabelOf(input.unitId);

  // 2-3. cease sellers who are not also buyers; nominations EFFECTED on death, REVOKED otherwise (BR-23-44)
  let shares: SharesOf | null = null;
  let reviewNominations = false;
  for (const e of active) {
    if (e.memberClass === 'NOMINAL' || !input.sellerResidentIds.includes(Number(e.residentId))) continue;
    if (buyerIds.has(Number(e.residentId))) continue;
    if (e.memberClass === 'ORDINARY') shares = sharesOf(e);
    const dayBefore = addDays(input.effectiveDate, -1);
    const admitted = ymdOf(e.admissionDate)!;
    const out = await ceaseEntry(
      ctx,
      e,
      {
        ceasedOn: dayBefore < admitted ? admitted : dayBefore,
        cessationReason: reason,
        ownershipTransferId: input.transferId,
      },
      reason === 'DECEASED' ? 'KEEP' : 'REVOKE',
      t,
    );
    if (reason === 'DECEASED') {
      // BR-23-44: EFFECTED on the transfer's effective date; the Secretary reviews it (the app does not decide who inherits)
      const setNo = await settleNominations(ctx, e, 'EFFECT', input.effectiveDate, 'Member deceased', t);
      if (setNo !== null) reviewNominations = true;
    } else void out;
  }

  // 4. buyers: the primary becomes (or stays) ORDINARY with the shares; the others JOINT
  const remaining = await activeEntriesOf(societyId, input.unitId, t);
  const stillOrdinary = remaining.find(e => e.memberClass === 'ORDINARY');
  if (stillOrdinary && primary && Number(stillOrdinary.residentId) !== primary.residentId) {
    shares = shares ?? sharesOf(stillOrdinary);
    await demoteEntry(ctx, stillOrdinary, t);
  }
  const admittedIds: number[] = [];
  const admittedUsers: number[] = [];
  const holders: MemberRegisterEntry[] = [];
  const ordered = primary ? [primary, ...input.buyers.filter(b => b !== primary)] : input.buyers;
  for (const b of ordered) {
    const isPrimary = b === primary;
    const mine = remaining.find(e => Number(e.residentId) === b.residentId && e.memberClass !== 'NOMINAL');
    if (mine) {
      if (isPrimary && mine.memberClass !== 'ORDINARY')
        await promoteEntry(ctx, mine, shares ?? sharesOf(mine), null, t);
      holders.push(mine);
      continue;
    }
    const e = await admitForTransfer(
      ctx,
      {
        unitId: input.unitId,
        residentId: b.residentId,
        memberClass: isPrimary ? 'ORDINARY' : 'JOINT',
        admissionDate: input.effectiveDate,
        ...(isPrimary && shares ? { shares } : {}),
      },
      input.transferId,
      t,
    );
    admittedIds.push(Number(e.id));
    holders.push(e);
    const r = await Resident.findOne({
      where: { id: b.residentId, societyId },
      attributes: ['userId'],
      transaction: t,
    });
    if (r?.userId) admittedUsers.push(Number(r.userId));
  }

  // 5. the certificate
  const live = await ShareCertificate.findAll({
    where: { societyId, unitId: input.unitId, status: ['DRAFT', 'PENDING_APPROVAL', 'ISSUED'] },
    order: [['id', 'ASC']],
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  const snapshotHolders: ShareHolder[] = [...holders]
    .sort(holderOrder)
    .slice(0, 6)
    .map(e => ({
      registerEntryId: Number(e.id),
      residentId: Number(e.residentId),
      name: e.memberName,
      memberClass: e.memberClass,
    }));
  const names = holderNamesOf(snapshotHolders.map(h => h.name));
  const main = live.find(c => c.certificateType !== 'DUPLICATE' || c.status === 'ISSUED') ?? null;
  let newCert: ShareCertificate | null = null;
  // pending duplicates of the old certificate go with it
  for (const c of live)
    if (c !== main) await cancelLive(ctx, c, 'Superseded by ownership transfer', input, t);
  if (main && snapshotHolders.length) {
    const base = {
      societyId,
      unitId: input.unitId,
      status: 'DRAFT',
      holdersJson: snapshotHolders,
      holderNames: names,
      sharesCount: main.sharesCount,
      shareNoFrom: main.shareNoFrom,
      shareNoTo: main.shareNoTo,
      faceValuePaise: main.faceValuePaise,
      totalValuePaise: main.totalValuePaise,
      paidUpPaise: main.paidUpPaise,
      ownershipTransferId: input.transferId,
      createdBy: userIdOf(ctx),
      updatedBy: userIdOf(ctx),
    };
    if (main.status === 'ISSUED') {
      const endorsement =
        `Transferred to ${names} on ${input.effectiveDate} (transfer ${input.transferId})`.slice(0, 500);
      await main.update(
        {
          status: 'TRANSFERRED',
          transferredOn: input.effectiveDate,
          endorsementText: endorsement,
          ...bump(main, ctx),
        } as never,
        { transaction: t },
      );
      const open = await lockOpenForEntity(societyId, APPROVAL_TYPE.shareAction, Number(main.id), t);
      if (open) await cancelApproval(ctx, Number(open.id), 'Superseded by ownership transfer', t);
      if (main.approvalRequestId) await main.update({ approvalRequestId: null } as never, { transaction: t });
      await auditDoc(ctx, t, {
        action: AUDIT.shareTransferred,
        entityType: ENTITY.shareCertificate,
        entityId: main.id,
        entityLabel: main.certificateNo,
        after: {
          status: 'TRANSFERRED',
          transferredOn: input.effectiveDate,
          ownershipTransferId: input.transferId,
        },
      });
      newCert = await ShareCertificate.create(
        { ...base, certificateType: 'TRANSFER', previousCertificateId: main.id } as never,
        { transaction: t },
      );
    } else {
      await cancelLive(ctx, main, 'Superseded by ownership transfer', input, t);
      newCert = await ShareCertificate.create({ ...base, certificateType: 'ORIGINAL' } as never, {
        transaction: t,
      });
    }
    await auditDoc(ctx, t, {
      action: AUDIT.shareCreated,
      entityType: ENTITY.shareCertificate,
      entityId: newCert.id,
      after: {
        certificateType: newCert.certificateType,
        previousCertificateId: newCert.previousCertificateId ?? null,
        holders: snapshotHolders.map(h => h.registerEntryId),
        shareNoFrom: newCert.shareNoFrom,
        shareNoTo: newCert.shareNoTo,
        ownershipTransferId: input.transferId,
      },
    });
  }

  // 6. notifications after commit
  if (newCert)
    notifyAfterCommit(
      t,
      NOTIFY.transferPendingCertificate,
      [{ roleKey: 'secretary' }],
      {
        unitLabel,
        shareCertificateId: Number(newCert.id),
        link: `/registers/share-certificates/${newCert.id}`,
      },
      { societyId },
    );
  if (reviewNominations) {
    const ceased = active.find(e => input.sellerResidentIds.includes(Number(e.residentId)));
    notifyAfterCommit(
      t,
      NOTIFY.nominationReview,
      [{ roleKey: 'secretary' }],
      {
        unitLabel,
        ...(ceased ? { entryId: Number(ceased.id) } : {}),
        link: `/registers/members/${ceased?.id ?? ''}`,
      },
      { societyId },
    );
  }
  if (admittedUsers.length)
    notifyAfterCommit(
      t,
      NOTIFY.memberAdmitted,
      admittedUsers.map(userId => ({ userId })),
      { unitLabel, admissionDate: dayLabel(input.effectiveDate), link: '/me/membership' },
      { societyId },
    );
  return { registerEntryIds: admittedIds, shareCertificateId: newCert ? Number(newCert.id) : null };
}

/** A DRAFT / PENDING_APPROVAL certificate (or pending duplicate) cancelled, its open approval cancelled too. */
async function cancelLive(
  ctx: Ctx,
  c: ShareCertificate,
  reason: string,
  input: TransferInput,
  t: Transaction,
): Promise<void> {
  if (c.status === 'ISSUED') return;
  const open = await lockOpenForEntity(Number(c.societyId), APPROVAL_TYPE.shareAction, Number(c.id), t);
  if (open) await cancelApproval(ctx, Number(open.id), reason, t);
  await c.update(
    {
      status: 'CANCELLED',
      cancelledOn: input.effectiveDate,
      cancelReason: reason,
      approvalRequestId: null,
      ...bump(c, ctx),
    } as never,
    { transaction: t },
  );
  await auditDoc(ctx, t, {
    action: AUDIT.shareCancelled,
    entityType: ENTITY.shareCertificate,
    entityId: c.id,
    after: { status: 'CANCELLED', ownershipTransferId: input.transferId },
    reason,
  });
}
