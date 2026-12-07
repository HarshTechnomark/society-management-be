import { rateUnits, roundHalfUp } from '../../lib/money';
import { LEDGER, type DepreciationMethod } from './vendors.constants';

/** PURE money rules: PO line amounts (BR-21-21), GST split checks (BR-21-34), match (BR-21-36), journal lines (BR-21-41), book value (BR-21-49). */

export interface LineAmounts {
  taxableValuePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  lineTotalPaise: number;
}
/** BR-21-21: one PO line. */
export function poLineAmounts(
  quantityMilli: number,
  ratePaise: number,
  gstRatePct: string,
  interState: boolean,
): LineAmounts {
  const taxable = roundHalfUp(BigInt(quantityMilli) * BigInt(ratePaise), 1000n);
  const r4 = rateUnits(gstRatePct);
  const t = BigInt(taxable);
  const half = interState ? 0 : roundHalfUp(t * r4, 2_000_000n);
  const igst = interState ? roundHalfUp(t * r4, 1_000_000n) : 0;
  return {
    taxableValuePaise: taxable,
    cgstPaise: half,
    sgstPaise: half,
    igstPaise: igst,
    lineTotalPaise: taxable + 2 * half + igst,
  };
}
/** Header totals = sums of the lines. */
export function poTotals(lines: LineAmounts[]): {
  subtotalPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  totalPaise: number;
} {
  const sum = (k: keyof LineAmounts) => lines.reduce((a, l) => a + l[k], 0);
  return {
    subtotalPaise: sum('taxableValuePaise'),
    cgstPaise: sum('cgstPaise'),
    sgstPaise: sum('sgstPaise'),
    igstPaise: sum('igstPaise'),
    totalPaise: sum('lineTotalPaise'),
  };
}
/** BR-21-34: the split is right for the state rule (`'SPLIT'` → GST_SPLIT_INVALID, `'NOT_ALLOWED'` → GST_NOT_ALLOWED). */
export function gstSplitProblem(
  b: { cgstPaise: number; sgstPaise: number; igstPaise: number },
  interState: boolean,
  gstAllowed: boolean,
): 'SPLIT' | 'NOT_ALLOWED' | null {
  const any = b.cgstPaise + b.sgstPaise + b.igstPaise > 0;
  if (!gstAllowed) return any ? 'NOT_ALLOWED' : null;
  if (interState) return b.cgstPaise || b.sgstPaise ? 'SPLIT' : null;
  return b.igstPaise || b.cgstPaise !== b.sgstPaise ? 'SPLIT' : null;
}
/** BR-21-34 total. */
export const billTotal = (b: {
  taxableValuePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  roundOffPaise: number;
}): number => b.taxableValuePaise + b.cgstPaise + b.sgstPaise + b.igstPaise + b.roundOffPaise;
/** BR-21-36 three-way match. */
export function matchBill(
  billTaxablePaise: number,
  billableTaxablePaise: number,
  tolerancePct: string,
  toleranceMaxPaise: number,
): { matchStatus: 'MATCHED' | 'VARIANCE'; variancePaise: number; tolerancePaise: number } {
  const tolerancePaise = Math.min(
    roundHalfUp(BigInt(Math.max(0, billableTaxablePaise)) * rateUnits(tolerancePct), 1_000_000n),
    toleranceMaxPaise,
  );
  const variancePaise = billTaxablePaise - billableTaxablePaise;
  return {
    matchStatus: variancePaise <= tolerancePaise ? 'MATCHED' : 'VARIANCE',
    variancePaise,
    tolerancePaise,
  };
}
/** BR-21-41 journal lines (balanced: Dr = total, Cr = net + TDS = total). */
export function billJournalLines(b: {
  ledgerAccountCode: string;
  totalPaise: number;
  claimedGstPaise: number;
  netPayablePaise: number;
  tdsPaise: number;
}): { accountCode: string; debitPaise: number; creditPaise: number }[] {
  const lines = [
    { accountCode: b.ledgerAccountCode, debitPaise: b.totalPaise - b.claimedGstPaise, creditPaise: 0 },
  ];
  if (b.claimedGstPaise > 0)
    lines.push({ accountCode: LEDGER.gstInput, debitPaise: b.claimedGstPaise, creditPaise: 0 });
  lines.push({ accountCode: LEDGER.vendorPayable, debitPaise: 0, creditPaise: b.netPayablePaise });
  if (b.tdsPaise > 0) lines.push({ accountCode: LEDGER.tdsPayable, debitPaise: 0, creditPaise: b.tdsPaise });
  return lines;
}
/** BR-21-49 book value (display only); null when method NONE or cost / purchase date missing. */
export function bookValue(a: {
  method: DepreciationMethod;
  costPaise: number | null;
  salvagePaise: number | null;
  usefulLifeYears: number | null;
  wdvRatePct: string | null;
  daysSincePurchase: number | null;
}): number | null {
  if (a.method === 'NONE' || a.costPaise == null || a.daysSincePurchase == null) return null;
  const cost = a.costPaise;
  const salvage = a.salvagePaise ?? 0;
  const days = Math.max(0, a.daysSincePurchase);
  if (a.method === 'SLM') {
    if (!a.usefulLifeYears) return null;
    const base = BigInt(cost - salvage);
    const dep = roundHalfUp(base * BigInt(days), BigInt(a.usefulLifeYears * 365));
    return cost - Math.min(cost - salvage, dep);
  }
  if (!a.wdvRatePct) return null;
  const rate = Number(a.wdvRatePct) / 100;
  return Math.max(salvage, Math.round(cost * Math.pow(1 - rate, days / 365)));
}
