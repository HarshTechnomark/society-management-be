import { LIMITS } from './reports.constants';
import { addDaysTo } from './reports.dates';
import type { AnomalyResult } from './reports.ports';
import { kpiMeta } from './reports.registry';

/**
 * Part 24.5: anomaly flags (BR-24-42, T24-51). The latest point v of a daily series is judged against the 180-day window that ends on
 * it: at least 60 points in the window, μ and population σ of the window's earlier points (σ > 0), flagged when |v − μ| ≥ 2σ.
 * Only KPIs with `anomaly = yes` (5.5).
 * The caller (24.1 trend, `advanced.kpi_anomalies`) decides whether the society's plan shows flags (`reports.anomaly_flags`).
 */
export interface AnomalyStats {
  latest: number;
  mean: number;
  sigma: number;
  z: number;
  points: number;
}

/** μ, σ and z of the window ending on the last point; null when fewer than 60 points or σ = 0. */
export function anomalyStats(points: readonly { date: string; value: number }[]): AnomalyStats | null {
  if (!points.length) return null;
  const last = points[points.length - 1]!;
  const from = addDaysTo(last.date, -(LIMITS.anomalyWindowDays - 1));
  const window = points.filter(p => p.date >= from && p.date <= last.date);
  if (window.length < LIMITS.anomalyMinPoints) return null;
  // the baseline is the history before the latest point (the latest value is the one judged)
  const base = window.slice(0, -1);
  const mean = base.reduce((s, p) => s + p.value, 0) / base.length;
  const variance = base.reduce((s, p) => s + (p.value - mean) ** 2, 0) / base.length;
  const sigma = Math.sqrt(variance);
  if (!(sigma > 0)) return null;
  return { latest: last.value, mean, sigma, z: (last.value - mean) / sigma, points: window.length };
}

/** Indian short money text: `₹4.2 L`, `₹1.3 Cr`, `₹12,500`. */
export function moneyShort(paise: number): string {
  const rupees = Math.abs(paise) / 100;
  if (rupees >= 1e7) return `₹${(rupees / 1e7).toFixed(1)} Cr`;
  if (rupees >= 1e5) return `₹${(rupees / 1e5).toFixed(1)} L`;
  return `₹${Math.round(rupees).toLocaleString('en-IN')}`;
}

/** "Outstanding dues is ₹4.2 L above its 6-month average" (BR-24-42). */
export function anomalyText(kpiKey: string, latest: number, mean: number): string {
  const k = kpiMeta(kpiKey);
  const label = k?.label ?? kpiKey;
  const diff = latest - mean;
  const amount =
    k?.unit === 'PAISE'
      ? moneyShort(diff)
      : k?.unit === 'BASIS_POINTS'
        ? `${(Math.abs(diff) / 100).toFixed(1)} points`
        : String(Math.round(Math.abs(diff)));
  return `${label} is ${amount} ${diff >= 0 ? 'above' : 'below'} its 6-month average`;
}

/** The `anomalyOf` seam (README section 1): null for KPIs without anomaly flags, short series and flat series. */
export function anomalyOf(kpiKey: string, points: { date: string; value: number }[]): AnomalyResult | null {
  if (!kpiMeta(kpiKey)?.anomaly) return null;
  const s = anomalyStats(points);
  if (!s) return null;
  const flagged = Math.abs(s.z) >= LIMITS.anomalySigma;
  return { flagged, zScore: s.z.toFixed(2), text: flagged ? anomalyText(kpiKey, s.latest, s.mean) : '' };
}
