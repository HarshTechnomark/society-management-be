import { Op } from 'sequelize';
import {
  MemberRegisterEntry,
  Nomination,
  Resident,
  ShareCertificate,
  UnitResident,
  sequelize,
} from '../../models';
import { nextNumber } from '../../utils/numberSequences';
import { SERIES } from './documents.constants';
import { defaultAddress, holderNamesOf, uniqueShareVerifyCode } from './documents.registers.core';
import type { DocumentsSeedReport } from './documents.seed';

/**
 * Part 23.3 demo seed (section 16, README 6): register entries for the owners of Sky Heights (primary owner ORDINARY, co-owners JOINT,
 * admitted on their link date), one ISSUED share certificate and one nomination set. Idempotent: a society with register entries is skipped.
 */
export async function seedRegistersFor(societyId: number): Promise<DocumentsSeedReport> {
  if (await MemberRegisterEntry.count({ where: { societyId } }))
    return { created: [], skipped: ['register entries exist'] };
  return sequelize.transaction(async t => {
    const links = await UnitResident.findAll({
      where: { societyId, relation: { [Op.in]: ['OWNER', 'CO_OWNER'] }, toDate: null },
      order: [
        ['unitId', 'ASC'],
        ['isPrimary', 'DESC'],
        ['id', 'ASC'],
      ],
      transaction: t,
    });
    const residents = new Map(
      (
        await Resident.findAll({
          where: { societyId, id: [...new Set(links.map(l => Number(l.residentId)))] },
          transaction: t,
        })
      ).map(r => [Number(r.id), r]),
    );
    let registerNo = 0;
    const seen = new Set<string>();
    const ordinaryOf = new Map<number, MemberRegisterEntry>();
    const jointsOf = new Map<number, MemberRegisterEntry[]>();
    for (const l of links) {
      const r = residents.get(Number(l.residentId));
      const key = `${l.unitId}:${l.residentId}`;
      if (!r || seen.has(key)) continue;
      seen.add(key);
      const ordinary = !ordinaryOf.has(Number(l.unitId));
      const fromDate = String(l.fromDate).slice(0, 10);
      const e = await MemberRegisterEntry.create(
        {
          societyId,
          registerNo: ++registerNo,
          unitId: l.unitId,
          residentId: l.residentId,
          memberClass: ordinary ? 'ORDINARY' : 'JOINT',
          memberName: r.name.slice(0, 150),
          address: await defaultAddress(societyId, Number(l.unitId), t),
          admissionDate: fromDate,
          entryDate: fromDate,
          sourceType: 'IMPORT',
          createdBy: null,
          updatedBy: null,
        } as never,
        { transaction: t },
      );
      if (ordinary) ordinaryOf.set(Number(l.unitId), e);
      else jointsOf.set(Number(l.unitId), [...(jointsOf.get(Number(l.unitId)) ?? []), e]);
    }
    const created = [`${registerNo} register entries`];
    const first = [...ordinaryOf.values()][0];
    if (first) {
      const holders = [first, ...(jointsOf.get(Number(first.unitId)) ?? [])].slice(0, 6);
      const issueDate = String(first.admissionDate).slice(0, 10);
      const c = await ShareCertificate.create(
        {
          societyId,
          unitId: first.unitId,
          certificateType: 'ORIGINAL',
          certificateNo: await nextNumber(societyId, SERIES.shareCertificate as never, { transaction: t }),
          status: 'ISSUED',
          holdersJson: holders.map(h => ({
            registerEntryId: Number(h.id),
            residentId: Number(h.residentId),
            name: h.memberName,
            memberClass: h.memberClass,
          })),
          holderNames: holderNamesOf(holders.map(h => h.memberName)),
          sharesCount: 5,
          shareNoFrom: 1,
          shareNoTo: 5,
          faceValuePaise: 5000,
          totalValuePaise: 25_000,
          paidUpPaise: 25_000,
          issueDate,
          verifyCode: await uniqueShareVerifyCode(t),
          pdfStatus: 'NOT_APPLICABLE',
          createdBy: null,
          updatedBy: null,
        } as never,
        { transaction: t },
      );
      for (const h of holders)
        await h.update(
          {
            shareCertificateId: c.id,
            ...(h.memberClass === 'ORDINARY'
              ? { sharesHeld: 5, shareNoFrom: 1, shareNoTo: 5, amountPaidPaise: 25_000 }
              : {}),
          } as never,
          { transaction: t },
        );
      await Nomination.create(
        {
          societyId,
          memberEntryId: first.id,
          unitId: first.unitId,
          setNo: 1,
          seqNo: 1,
          nomineeName: 'Demo Nominee',
          relationship: 'SPOUSE',
          nomineeAddress: first.address,
          nomineeMobile: null,
          sharePercent: '100.0000',
          nominationDate: issueDate,
          status: 'ACTIVE',
          createdBy: null,
          updatedBy: null,
        } as never,
        { transaction: t },
      );
      created.push(`share certificate ${c.certificateNo}`, 'one nomination set');
    }
    return { created, skipped: [] };
  });
}
