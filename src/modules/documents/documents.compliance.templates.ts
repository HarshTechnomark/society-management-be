import {
  VERIFY_LOCALLY_TEXT,
  type ComplianceCategory,
  type ComplianceItemType,
  type Recurrence,
} from './documents.constants';

/**
 * Section 7.13: seeded compliance templates (code constants, not rows; BR-23-74). Every template carries `verifyLocally = true` and the
 * BR-23-61 text. "Anchor chosen by the society" templates need `anchorDate` when an item is created from them (`422 RECURRENCE_INVALID`).
 */
export interface ComplianceTemplate {
  templateKey: ComplianceItemType;
  title: string;
  itemType: ComplianceItemType;
  category: ComplianceCategory;
  recurrence: Exclude<Recurrence, 'SOURCE'>;
  relativeMonths: number | null;
  relativeDays: number | null;
  /** Suggested anchor `MM-DD` (INCOME_TAX_RETURN: 31 October); null = chosen by the society. */
  suggestedAnchorMonthDay: string | null;
  /** True when the society must give `anchorDate`. */
  needsAnchor: boolean;
  leadDays: number;
  reminderDays: number[];
  evidenceRequired: boolean;
  guidance: string;
  verifyLocally: true;
  disclaimer: string;
}

const t = (
  templateKey: ComplianceItemType,
  title: string,
  category: ComplianceCategory,
  recurrence: Exclude<Recurrence, 'SOURCE'>,
  leadDays: number,
  evidenceRequired: boolean,
  guidance: string,
  o: { relativeMonths?: number; suggestedAnchorMonthDay?: string; needsAnchor?: boolean } = {},
): ComplianceTemplate => ({
  templateKey,
  title,
  itemType: templateKey,
  category,
  recurrence,
  relativeMonths: recurrence === 'FY_END_RELATIVE' ? (o.relativeMonths ?? 0) : null,
  relativeDays: recurrence === 'FY_END_RELATIVE' ? 0 : null,
  suggestedAnchorMonthDay: o.suggestedAnchorMonthDay ?? null,
  needsAnchor: o.needsAnchor ?? recurrence !== 'FY_END_RELATIVE',
  leadDays,
  reminderDays: [30, 7, 1],
  evidenceRequired,
  guidance,
  verifyLocally: true,
  disclaimer: VERIFY_LOCALLY_TEXT,
});

export const COMPLIANCE_TEMPLATES: readonly ComplianceTemplate[] = [
  t(
    'AGM',
    'Annual General Meeting',
    'LEGAL',
    'FY_END_RELATIVE',
    60,
    true,
    'Hold the AGM within 6 months of the financial year end (30 September).',
    { relativeMonths: 6 },
  ),
  t(
    'STATUTORY_AUDIT',
    'Statutory audit of accounts',
    'FINANCIAL',
    'FY_END_RELATIVE',
    45,
    true,
    'Finish the statutory audit within 3 months of the financial year end (30 June).',
    { relativeMonths: 3 },
  ),
  t(
    'ANNUAL_RETURN',
    'Audit report and annual return to the Registrar',
    'LEGAL',
    'FY_END_RELATIVE',
    45,
    true,
    'File the audit report and annual return within 7 months of the financial year end (31 October).',
    { relativeMonths: 7 },
  ),
  t(
    'INCOME_TAX_RETURN',
    'Income tax return',
    'FINANCIAL',
    'YEARLY',
    45,
    true,
    'File the society income tax return by 31 October.',
    { suggestedAnchorMonthDay: '10-31' },
  ),
  t(
    'INSURANCE_RENEWAL',
    'Building insurance renewal',
    'INSURANCE',
    'YEARLY',
    45,
    true,
    'Renew the building insurance before the policy ends.',
  ),
  t(
    'FIRE_NOC',
    'Fire safety certificate (Form B, half-yearly)',
    'SAFETY',
    'HALF_YEARLY',
    30,
    true,
    'Get the fire safety certificate (Form B) from a licensed agency every six months.',
  ),
  t(
    'LIFT_LICENCE',
    'Lift licence and inspection',
    'SAFETY',
    'YEARLY',
    45,
    true,
    'Renew the lift licence after the yearly inspection.',
  ),
  t(
    'ELECTRICAL_INSPECTION',
    'Electrical installation inspection',
    'SAFETY',
    'YEARLY',
    30,
    true,
    'Get the electrical installation inspected and keep the report.',
  ),
  t(
    'POLLUTION_CONSENT',
    'Pollution control consent (DG set)',
    'SAFETY',
    'YEARLY',
    30,
    true,
    'Renew the pollution control consent of the DG set.',
  ),
  t(
    'WATER_TANK_CLEANING',
    'Water tank cleaning',
    'OPERATIONS',
    'HALF_YEARLY',
    14,
    false,
    'Clean and disinfect the overhead and underground tanks.',
  ),
  t(
    'PEST_CONTROL',
    'Pest control',
    'OPERATIONS',
    'QUARTERLY',
    14,
    false,
    'Treat the common areas for pests.',
  ),
  t(
    'AMC_RENEWAL',
    'AMC renewal (lift, DG, pumps)',
    'OPERATIONS',
    'YEARLY',
    30,
    true,
    'Renew the annual maintenance contracts before they end.',
  ),
  t(
    'COMMITTEE_ELECTION',
    'Committee election',
    'LEGAL',
    'ONE_TIME',
    90,
    true,
    'Hold the committee election before the current term ends.',
  ),
];

export const complianceTemplate = (key: string): ComplianceTemplate | undefined =>
  COMPLIANCE_TEMPLATES.find(x => x.templateKey === key);
