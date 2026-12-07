import { Op } from 'sequelize';
import { addMinutes, now } from '../../lib/clock';
import { RuleViolation, Society, SocietyRule, Unit, UnitResident } from '../../models';
import { addDays } from './documents.calc';
import { docTx, documentsSettings, societyCtx, todayOf } from './documents.shared';
import { ensureRulesSeeded } from './documents.rulebook.service';

/**
 * Part 23.4 demo seed (section 16, README 6): the seeded rules of 7.15 for every society (PARKING published, five drafts), and for the demo
 * society NOISE published and one violation of a flat in NOTICE_SENT. Idempotent: NOISE is published only while it is still the seeded
 * draft; the violation is created only when the society has none.
 */
export async function seedRulebookFor(
  societyIds: number[],
  demoSocietyId: number | null,
): Promise<{ created: string[]; skipped: string[] }> {
  const created: string[] = [];
  const skipped: string[] = [];
  for (const sid of societyIds) {
    const n = await ensureRulesSeeded(sid);
    if (n) created.push(`society ${sid}: ${n} seeded rules`);
  }
  if (!demoSocietyId) return { created, skipped };
  const ctx = await societyCtx(demoSocietyId, 'seed');
  const today = todayOf(ctx);
  const noise = await SocietyRule.findOne({ where: { societyId: demoSocietyId, ruleKey: 'NOISE' } });
  if (noise && noise.status === 'DRAFT' && Number(noise.versionNo) === 1) {
    await noise.update({
      status: 'PUBLISHED',
      effectiveFrom: today,
      publishedAt: now(),
      firstOffenceWarning: true,
      escalation: [
        { offenceNo: 2, multiplierPercent: 150 },
        { offenceNo: 3, multiplierPercent: 200 },
      ],
      version: Number(noise.version) + 1,
    });
    created.push('NOISE published');
  } else skipped.push('NOISE already published or edited');
  if (await RuleViolation.count({ where: { societyId: demoSocietyId } })) {
    skipped.push('demo violation (the society has violations)');
    return { created, skipped };
  }
  const rule = await SocietyRule.findOne({
    where: { societyId: demoSocietyId, ruleKey: 'NOISE', status: 'PUBLISHED' },
  });
  const link = await UnitResident.findOne({
    where: {
      societyId: demoSocietyId,
      relation: 'OWNER',
      fromDate: { [Op.lte]: today },
      [Op.or]: [{ toDate: null }, { toDate: { [Op.gte]: today } }],
    } as never,
    order: [['unitId', 'ASC']],
  });
  const unit = link ? await Unit.findByPk(link.unitId) : null;
  if (!rule || !link || !unit) {
    skipped.push('demo violation (no published NOISE rule or no owner)');
    return { created, skipped };
  }
  const set = await documentsSettings(demoSocietyId);
  await docTx(async t => {
    await RuleViolation.create(
      {
        societyId: demoSocietyId,
        unitId: Number(unit.id),
        offenderResidentId: Number(link.residentId),
        ruleId: Number(rule.id),
        ruleKey: rule.ruleKey,
        ruleVersionNo: Number(rule.versionNo),
        source: 'ADMIN',
        status: 'NOTICE_SENT',
        occurredOn: addDays(today, -2),
        description: 'Loud music after 11 pm on Saturday night, reported by neighbours on two floors.',
        location: 'Flat balcony',
        reportedByUserId: null,
        reportedAt: addMinutes(now(), -24 * 60),
        noticeIssuedAt: now(),
        noticeMessage: 'Please explain the noise complaint received about your flat on Saturday night.',
        responseDueOn: addDays(today, set.noticeResponseDays),
        createdBy: null,
        updatedBy: null,
      } as never,
      { transaction: t },
    );
  });
  created.push(`violation of ${unit.label} in NOTICE_SENT`);
  return { created, skipped };
}

export async function allRuleSocietyIds(): Promise<number[]> {
  const rows = await Society.findAll({
    attributes: ['id'],
    where: { status: { [Op.ne]: 'CLOSED' } },
    order: [['id', 'ASC']],
  });
  return rows.map(s => Number(s.id));
}
