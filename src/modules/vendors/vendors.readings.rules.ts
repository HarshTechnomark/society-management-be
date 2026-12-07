import { rateUnits, roundHalfUp } from '../../lib/money';
import type { MeterScope, ReadingFlag, ReadingType } from './vendors.constants';

/** PURE reading rules: consumption (BR-21-64) and flags (BR-21-65). Values are milli-units; `multiplier` is a 4-decimal string. */
export type ConsumptionResult =
  { ok: true; consumptionMilli: number } | { ok: false; code: 'READING_DECREASED' };

export function consumption(i: {
  readingType: ReadingType;
  readingMilli: number;
  previousMilli: number;
  multiplier: string;
  resetConsumptionMilli?: number | null;
}): ConsumptionResult {
  if (i.readingType === 'RESET') return { ok: true, consumptionMilli: i.resetConsumptionMilli ?? 0 };
  if (i.readingMilli < i.previousMilli) return { ok: false, code: 'READING_DECREASED' };
  return {
    ok: true,
    consumptionMilli: roundHalfUp(
      BigInt(i.readingMilli - i.previousMilli) * rateUnits(i.multiplier),
      10_000n,
    ),
  };
}
/** Average of the last 3 APPROVED consumptions, null when fewer than 3 (BR-21-65; also `averageConsumptionMilli` of route rows). */
export function averageOfLast3(approvedConsumptions: number[]): number | null {
  if (approvedConsumptions.length < 3) return null;
  const last = approvedConsumptions.slice(-3);
  return roundHalfUp(
    last.reduce((a, b) => a + b, 0),
    3,
  );
}
/** BR-21-65 flag. `approvedConsumptions` oldest first. */
export function readingFlag(i: {
  consumptionMilli: number;
  scope: MeterScope;
  approvedConsumptions: number[];
  highFactor: string;
}): ReadingFlag {
  if (i.approvedConsumptions.length >= 3) {
    const sum3 = i.approvedConsumptions.slice(-3).reduce((a, b) => a + b, 0);
    // exact: consumption > factor × (sum3 ÷ 3)  ⇔  consumption × 3 × 10,000 > sum3 × factor4
    if (BigInt(i.consumptionMilli) * 30_000n > BigInt(sum3) * rateUnits(i.highFactor)) return 'HIGH';
  }
  if (i.consumptionMilli === 0 && i.scope === 'UNIT') return 'ZERO';
  return 'NONE';
}
