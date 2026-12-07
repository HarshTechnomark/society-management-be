import { Op } from 'sequelize';
import { CertificateRequest, Society, UnitResident } from '../../models';
import { nextNumber } from '../../utils/numberSequences';
import { addDays } from './documents.calc';
import { balanceOf, uniqueVerifyCode } from './documents.certificates.core';
import { renderCertificate } from './documents.certificates.jobs';
import { createCore } from './documents.certificates.service';
import { CERTIFICATE_TEMPLATE_VERSION, SERIES } from './documents.constants';
import { docTx, societyCtx, todayOf } from './documents.shared';

/**
 * Part 23.2 demo seed (section 16, README section 6): Sky Heights gets one ISSUED NOC (leave and licence, with its PDF) and one
 * PENDING_APPROVAL NO_DUES request in the module 14 inbox. Idempotent: nothing is added when the society already has requests of the type.
 * Development only; the PDF goes to the module 01 placeholder store (memory) until module 01 files are built.
 */
export interface CertificatesSeedReport {
  created: string[];
  skipped: string[];
}
export async function seedCertificates(): Promise<CertificatesSeedReport> {
  if (process.env.NODE_ENV === 'production') return { created: [], skipped: ['production'] };
  const society = await Society.findOne({ where: { slug: 'sky-heights' } });
  if (!society) return { created: [], skipped: ['sky-heights missing'] };
  const societyId = society.id!;
  const ctx = await societyCtx(societyId, 'seed-certificates');
  const today = todayOf(ctx);
  const report: CertificatesSeedReport = { created: [], skipped: [] };
  const owners = await UnitResident.findAll({
    where: {
      societyId,
      relation: 'OWNER',
      fromDate: { [Op.lte]: today },
      [Op.or]: [{ toDate: null }, { toDate: { [Op.gte]: today } }],
    } as never,
    order: [['unitId', 'ASC']],
  });
  if (owners.length < 2) return { created: [], skipped: ['Sky Heights has fewer than two owners'] };

  // one ISSUED NOC (leave and licence: dues policy MENTION, never blocked)
  if (await CertificateRequest.count({ where: { societyId, certificateType: 'NOC_RENT' } }))
    report.skipped.push('NOC_RENT exists');
  else {
    const o = owners[0]!;
    const balance = await balanceOf(societyId, o.unitId);
    const id = await docTx(async t => {
      const row = await CertificateRequest.create(
        {
          societyId,
          unitId: o.unitId,
          certificateType: 'NOC_RENT',
          requesterResidentId: o.residentId,
          requesterRole: 'OWNER',
          raisedBy: 'RESIDENT',
          purposeText: 'Leave and licence agreement',
          details: { tenantName: 'Arjun Mehta', startDate: addDays(today, 10), endDate: addDays(today, 374) },
          status: 'APPROVED',
          duesPolicy: 'MENTION',
          duesBalancePaise: balance,
          feePaise: 0,
          certificateNo: await nextNumber(societyId, SERIES.certificate as never, { transaction: t }),
          verifyCode: await uniqueVerifyCode(t),
          issuedOn: today,
          validUntil: addDays(today, 89),
          templateVersion: CERTIFICATE_TEMPLATE_VERSION,
          pdfStatus: 'PENDING',
          createdBy: null,
          updatedBy: null,
        },
        { transaction: t },
      );
      return row.id;
    });
    await renderCertificate(societyId, id);
    report.created.push(`ISSUED NOC_RENT request ${id}`);
  }

  // one PENDING_APPROVAL NO_DUES (a flat without dues; the approval appears in the module 14 inbox)
  if (await CertificateRequest.count({ where: { societyId, certificateType: 'NO_DUES' } }))
    report.skipped.push('NO_DUES exists');
  else {
    let done = false;
    for (const o of owners.slice(1)) {
      if ((await balanceOf(societyId, o.unitId)) > 0) continue;
      const row = await docTx(t =>
        createCore(
          ctx,
          {
            unitId: o.unitId,
            certificateType: 'NO_DUES',
            details: {},
            purposeText: 'Home loan',
            requesterResidentId: o.residentId,
            raisedBy: 'RESIDENT',
          },
          t,
        ),
      );
      report.created.push(`${row.status} NO_DUES request ${row.id}`);
      done = true;
      break;
    }
    if (!done) report.skipped.push('NO_DUES: every owner flat has dues');
  }
  return report;
}
