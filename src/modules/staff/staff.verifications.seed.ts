import { Op } from 'sequelize';
import { DomesticHelp, SocietyStaff, StaffVerification, sequelize } from '../../models';
import { now } from '../../lib/clock';
import type { PersonType } from './staff.constants';
import { demoSocietyId, type StaffSeedReport } from './staff.seed';
import { addDaysYmd, addMonthsYmd, todayIn } from './staff.time';
import { refreshMirror } from './staff.verifications.service';

/**
 * Part 20.1 demo seed (7.10, `sky-heights` only): police verifications for the staff (VERIFIED for 24 months, one — plumber Ramesh Yadav —
 * expiring in 7 days, the newest housekeeper SUBMITTED), an ID proof for the manager, and police records for the first helps when 20.2 has
 * seeded them (one SUBMITTED by a resident is left for 20.4's flats). Mirrors are refreshed (BR-20-45). Idempotent (skipped when the society
 * already has verification records); development only. Documents are not attached (no file store in the seed).
 */
export async function seedStaffVerifications(): Promise<StaffSeedReport> {
  const demo = await demoSocietyId();
  if ('skipped' in demo) return { created: [], skipped: [demo.skipped] };
  const societyId = demo.societyId;
  if (await StaffVerification.count({ where: { societyId } }))
    return { created: [], skipped: ['verifications already present'] };
  const today = todayIn(now());
  const staff = await SocietyStaff.findAll({
    where: { societyId, status: { [Op.ne]: 'EXITED' } },
    order: [['id', 'ASC']],
  });
  const helps = await DomesticHelp.findAll({
    where: { societyId, status: 'ACTIVE' },
    order: [['id', 'ASC']],
    limit: 4,
  });
  const rows: {
    personType: PersonType;
    personId: number;
    verificationType: 'POLICE' | 'ID_PROOF';
    status: 'SUBMITTED' | 'VERIFIED';
    expiresOn?: string;
    label: string;
  }[] = [];
  for (const s of staff) {
    if (s.name === 'Rekha More')
      rows.push({
        personType: 'STAFF',
        personId: s.id,
        verificationType: 'POLICE',
        status: 'SUBMITTED',
        label: s.name,
      });
    else
      rows.push({
        personType: 'STAFF',
        personId: s.id,
        verificationType: 'POLICE',
        status: 'VERIFIED',
        expiresOn: s.name === 'Ramesh Yadav' ? addDaysYmd(today, 7) : undefined,
        label: s.name,
      });
    if (s.category === 'MANAGER')
      rows.push({
        personType: 'STAFF',
        personId: s.id,
        verificationType: 'ID_PROOF',
        status: 'VERIFIED',
        label: `${s.name} ID`,
      });
  }
  for (const [i, h] of helps.entries())
    rows.push({
      personType: 'HELP',
      personId: h.id,
      verificationType: 'POLICE',
      status: i === helps.length - 1 && helps.length > 1 ? 'SUBMITTED' : 'VERIFIED',
      label: h.name,
    });
  const report: StaffSeedReport = { created: [], skipped: [] };
  await sequelize.transaction(async t => {
    for (const r of rows) {
      const verifiedOn = addDaysYmd(today, -60);
      const verified = r.status === 'VERIFIED';
      await StaffVerification.create(
        {
          societyId,
          personType: r.personType,
          staffId: r.personType === 'STAFF' ? r.personId : null,
          domesticHelpId: r.personType === 'HELP' ? r.personId : null,
          verificationType: r.verificationType,
          idDocumentType: r.verificationType === 'ID_PROOF' ? 'PAN' : null,
          idLast4: r.verificationType === 'ID_PROOF' ? '4F2K' : null,
          title: null,
          status: r.status,
          policeStation: r.verificationType === 'POLICE' ? 'Baner Police Station' : null,
          referenceNo: r.verificationType === 'POLICE' ? `PV/${r.personId}` : null,
          submittedOn: addDaysYmd(today, -75),
          verifiedOn: verified ? verifiedOn : null,
          expiresOn: verified
            ? (r.expiresOn ?? (r.verificationType === 'POLICE' ? addMonthsYmd(verifiedOn, 24) : null))
            : null,
          documentFileId: null,
          backFileId: null,
          rejectionReason: null,
          verifiedBy: null,
          submittedVia: 'ADMIN',
          isCurrent: true,
          lastReminderDays: null,
          createdBy: null,
          updatedBy: null,
          version: 1,
        } as never,
        { transaction: t },
      );
      await refreshMirror(societyId, r.personType, r.personId, t);
      report.created.push(`${r.verificationType} ${r.status} ${r.label}`);
    }
  });
  return report;
}
