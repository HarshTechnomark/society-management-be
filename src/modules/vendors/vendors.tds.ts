import { rateUnits, roundHalfUp } from '../../lib/money';
import type { TdsSection, TdsThreshold } from './vendors.constants';

/**
 * PURE TDS suggestion (BR-21-37). Sections, thresholds and rates are data with effective dates (section 17 open question: the Income-tax Act 2025
 * renumbers sections; codes `194C` / `194J` stay as stored values until a CA confirms). Add a row with a later `from` to change a rule.
 */
export interface TdsRule {
  section: Exclude<TdsSection, 'NONE'>;
  from: string;
  /** Paise; null = no single-bill threshold. */
  singlePaise: number | null;
  aggregatePaise: number;
  /** Rate for individuals / HUF (PAN 4th character P or H). */
  individualRatePct: string;
  otherRatePct: string;
}
export const TDS_RULES: readonly TdsRule[] = [
  {
    section: '194C',
    from: '2020-04-01',
    singlePaise: 3_000_000,
    aggregatePaise: 10_000_000,
    individualRatePct: '1.0000',
    otherRatePct: '2.0000',
  },
  {
    section: '194J',
    from: '2020-04-01',
    singlePaise: null,
    aggregatePaise: 5_000_000,
    individualRatePct: '10.0000',
    otherRatePct: '10.0000',
  },
];
export const NO_PAN_RATE_PCT = '20.0000';

export function ruleFor(section: Exclude<TdsSection, 'NONE'>, billDate: string): TdsRule {
  const rows = TDS_RULES.filter(r => r.section === section && r.from <= billDate).sort((a, b) =>
    a.from < b.from ? 1 : -1,
  );
  return rows[0] ?? TDS_RULES.find(r => r.section === section)!;
}
/** Rate: vendor override (lower-deduction certificate), else no PAN → 20 %, else by PAN holder type. */
export function tdsRate(
  section: TdsSection,
  pan: string | null,
  overridePct: string | null,
  billDate: string,
): string {
  if (section === 'NONE') return '0.0000';
  if (overridePct != null) return overridePct;
  if (!pan) return NO_PAN_RATE_PCT;
  const r = ruleFor(section, billDate);
  return pan[3] === 'P' || pan[3] === 'H' ? r.individualRatePct : r.otherRatePct;
}
/** `pct(x) = roundHalfUp(x × rate4, 1,000,000)`, then half-up to whole rupees. */
export const tdsPct = (paise: number, ratePct: string): number =>
  roundHalfUp(roundHalfUp(BigInt(paise) * rateUnits(ratePct), 1_000_000n), 100) * 100;

export interface TdsSuggestion {
  section: TdsSection;
  ratePct: string;
  priorTaxablePaise: number;
  priorTdsPaise: number;
  thresholdCrossed: TdsThreshold;
  suggestedTdsPaise: number;
}
/** BR-21-37 suggestion for one bill. `prior*` = the vendor's other counted bills of the same FY and section. */
export function suggestTds(i: {
  section: TdsSection;
  pan: string | null;
  overrideRatePct: string | null;
  billDate: string;
  taxablePaise: number;
  priorTaxablePaise: number;
  priorTdsPaise: number;
}): TdsSuggestion {
  const base = { section: i.section, priorTaxablePaise: i.priorTaxablePaise, priorTdsPaise: i.priorTdsPaise };
  if (i.section === 'NONE')
    return { ...base, ratePct: '0.0000', thresholdCrossed: 'NONE', suggestedTdsPaise: 0 };
  const ratePct = tdsRate(i.section, i.pan, i.overrideRatePct, i.billDate);
  const r = ruleFor(i.section, i.billDate);
  const cumulative = i.priorTaxablePaise + i.taxablePaise;
  if (cumulative > r.aggregatePaise)
    return {
      ...base,
      ratePct,
      thresholdCrossed: 'AGGREGATE',
      suggestedTdsPaise: Math.max(0, tdsPct(cumulative, ratePct) - i.priorTdsPaise),
    };
  if (r.singlePaise != null && i.taxablePaise > r.singlePaise)
    return {
      ...base,
      ratePct,
      thresholdCrossed: 'SINGLE',
      suggestedTdsPaise: tdsPct(i.taxablePaise, ratePct),
    };
  return { ...base, ratePct, thresholdCrossed: 'NONE', suggestedTdsPaise: 0 };
}
/** Indian financial year of a date: `2026-10-12` → `2026-27`. */
export function financialYearOf(ymd: string): string {
  const y = Number(ymd.slice(0, 4));
  const start = Number(ymd.slice(5, 7)) >= 4 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}
