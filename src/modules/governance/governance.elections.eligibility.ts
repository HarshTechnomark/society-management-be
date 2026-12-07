import { Op, type Transaction } from 'sequelize';
import { now } from '../../lib/clock';
import { Election, ElectionCandidate } from '../../models';
import type { Ctx } from '../../types/context';
import type { CandidateIneligibleReason } from './governance.constants';
import { selectRows, societyIdOf, todayOf } from './governance.shared';
import { addMonthsYmd } from './governance.time';

/**
 * BR-22-59 candidate eligibility, run at filing and again at scrutiny (both stored in `eligibilityCheck`). Reason codes in a fixed order;
 * the first one is the error code detail of `422 NOMINATION_NOT_ELIGIBLE`.
 */
export interface EligibilityResult {
  at: string;
  passed: boolean;
  reasons: CandidateIneligibleReason[];
}

interface LinkRow {
  relation: string;
  canLogin: number | boolean;
  isResiding: number | boolean;
  fromDate: string;
  userStatus: string | null;
}

export async function candidateEligibility(
  ctx: Ctx,
  e: Election,
  o: { userId: number; unitId: number; exceptCandidateId?: number },
  t?: Transaction,
): Promise<EligibilityResult> {
  const societyId = societyIdOf(ctx);
  const today = todayOf(ctx);
  const rules = e.candidateRules;
  const reasons: CandidateIneligibleReason[] = [];
  const links = await selectRows<LinkRow>(
    `SELECT ur.relation, ur.canLogin, ur.isResiding, ur.fromDate, u.status AS userStatus
       FROM unit_residents ur
       JOIN residents r ON r.id = ur.residentId AND r.deletedAt IS NULL AND r.status = 'ACTIVE'
       LEFT JOIN users u ON u.id = r.userId
      WHERE ur.societyId = :societyId AND ur.unitId = :unitId AND r.userId = :userId
        AND ur.relation IN ('OWNER','CO_OWNER','TENANT','FAMILY')
        AND ur.fromDate <= :today AND (ur.toDate IS NULL OR ur.toDate >= :today)`,
    { societyId, unitId: o.unitId, userId: o.userId, today },
    t,
  );
  const owner = links.filter(l => l.relation === 'OWNER' || l.relation === 'CO_OWNER');
  const truthy = (v: number | boolean) => v === true || Number(v) === 1;
  if (rules.ownersOnly && !owner.length) reasons.push('NOT_OWNER');
  if (!links.some(l => truthy(l.canLogin) && l.userStatus === 'ACTIVE')) reasons.push('NO_LOGIN');
  if (rules.minOwnershipMonths > 0) {
    const since = owner.map(l => String(l.fromDate).slice(0, 10)).sort()[0];
    if (!since || since > addMonthsYmd(today, -rules.minOwnershipMonths)) reasons.push('MIN_TENURE');
  }
  if (rules.duesCleared) {
    const [b] = await selectRows<{ balance: number | string | null }>(
      `SELECT COALESCE(SUM(debitPaise), 0) - COALESCE(SUM(creditPaise), 0) AS balance
         FROM unit_ledger_entries WHERE societyId = :societyId AND unitId = :unitId`,
      { societyId, unitId: o.unitId },
      t,
    );
    if (Number(b?.balance ?? 0) > rules.maxDuesPaise) reasons.push('DUES');
  }
  if (rules.onePerFlat) {
    const other = await ElectionCandidate.count({
      where: {
        electionId: e.id,
        unitId: o.unitId,
        userId: { [Op.ne]: o.userId },
        status: { [Op.in]: ['SUBMITTED', 'ACCEPTED'] },
        ...(o.exceptCandidateId ? { id: { [Op.ne]: o.exceptCandidateId } } : {}),
      },
      transaction: t,
    });
    if (other) reasons.push('FLAT_ALREADY_REPRESENTED');
  }
  if (rules.residingOnly && !links.some(l => truthy(l.isResiding))) reasons.push('NOT_RESIDING');
  if (o.userId === Number(e.returningOfficerUserId)) reasons.push('IS_RETURNING_OFFICER');
  return { at: now().toISOString(), passed: !reasons.length, reasons };
}
