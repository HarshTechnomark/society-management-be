import { ComplianceItem } from '../../models';
import { entitlements } from '../subscriptions/subscriptions.public';
import { addMonthsClamped } from './documents.compliance.core';
import { insertItem } from './documents.compliance.service';
import { ENT } from './documents.constants';
import { addDays } from './documents.calc';
import { docTx, societyCtx, todayOf } from './documents.shared';
import type { DocumentsSeedReport } from './documents.seed';

/**
 * Part 23.5 demo seed (section 16): AGM, statutory audit, fire NOC and lift licence items for the demo society when its plan has the
 * compliance calendar. Idempotent per template key; anchors are relative to the seed day so the calendar shows DUE and UPCOMING rows.
 */
export async function seedComplianceFor(societyId: number): Promise<DocumentsSeedReport> {
  const report: DocumentsSeedReport = { created: [], skipped: [] };
  if (!(await entitlements.isFeatureOn(societyId, ENT.complianceCalendar as never))) {
    report.skipped.push('plan has no compliance calendar');
    return report;
  }
  const ctx = await societyCtx(societyId, 'seed');
  const today = todayOf(ctx);
  const plans = [
    { templateKey: 'AGM' },
    { templateKey: 'STATUTORY_AUDIT' },
    { templateKey: 'FIRE_NOC', anchorDate: addDays(today, 20) },
    { templateKey: 'LIFT_LICENCE', anchorDate: addMonthsClamped(today, 3) },
  ];
  for (const p of plans) {
    const exists = await ComplianceItem.count({ where: { societyId, templateKey: p.templateKey } });
    if (exists) {
      report.skipped.push(`${p.templateKey} exists`);
      continue;
    }
    await docTx(t => insertItem(ctx, p as never, t));
    report.created.push(`compliance item ${p.templateKey}`);
  }
  return report;
}
