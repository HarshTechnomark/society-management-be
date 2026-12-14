import { env } from '../../lib/env';
import { AppError } from '../../utils/errors';
import { balance, accountReports, cashBook, expenseReports } from '../accounts/accounts.public';
import { ReadTimeoutError as AccountsTimeout } from '../accounts/accounts.public';
import { helpdeskReports } from '../helpdesk/helpdesk.public';
import { staffStats, staffReports } from '../staff/staff.public';
import { gateStats, gateReports, guardShifts, ReadTimeoutError as GateTimeout } from '../gate/gate.public';
import { bookings, amenityReports } from '../amenities/amenities.public';
import { reach, noticeReports } from '../communication/communication.public';
import { countForUser } from '../approvals/approvals.public';
import { units } from '../society-setup/society-setup.public';
import {
  residents,
  residentsReports,
  ReadTimeoutError as ResidentsTimeout,
} from '../residents/residents.public';
import {
  unitLedger,
  invoices,
  billingReports,
  ReadTimeoutError as BillingTimeout,
} from '../billing/billing.public';
import { platformBilling } from '../platform-billing/platform-billing.public';
import { paymentsReports } from '../payments/payments.public';
import { vendorReports } from '../vendors/vendors.public';
import { complianceReports } from '../documents/documents.public';
import { parkingReports } from '../parking/parking.public';
import { communityReports } from '../community/community.public';
import { ERR, LIMITS } from './reports.constants';

/**
 * Section 5.4 readers behind one replaceable object (README section 3). Module 24 calls owner functions ONLY through `readers()`, so tests
 * can make one throw or time out (`setReaders({ staffStats: { today: async () => { throw … } } })`, T24-03) and `resetReaders()` after.
 */
const defaults = {
  balance,
  accountReports,
  cashBook,
  expenseReports,
  helpdeskReports,
  staffStats,
  staffReports,
  gateStats,
  gateReports,
  guardShifts,
  bookings,
  amenityReports,
  reach,
  noticeReports,
  approvals: { countForUser },
  units,
  residents,
  residentsReports,
  unitLedger,
  invoices,
  billingReports,
  platformBilling,
  paymentsReports,
  vendorReports,
  complianceReports,
  parkingReports,
  // module 26 (8.24, BR-26-69): read by the community report set (`reports.standard_community_reports`, reserved in spec 24 section 17)
  communityReports,
};
export type Readers = typeof defaults;
type ReadersPatch = { [K in keyof Readers]?: Partial<Readers[K]> };

let current: Readers = defaults;
export const readers = (): Readers => current;
/** Test helper: replace some functions (shallow merge per namespace). */
export function setReaders(patch: ReadersPatch): void {
  const next = { ...current } as Record<string, unknown>;
  for (const [k, v] of Object.entries(patch)) next[k] = { ...(current as Record<string, object>)[k], ...v };
  current = next as Readers;
}
export function resetReaders(): void {
  current = defaults;
}

// ------------------------------------------------------------------ deadlines (BR-24-36)
export interface ReadOpts {
  deadlineMs: number;
  replica?: boolean;
}
/** `tile` 2.5 s (Today), `interactive` 10 s (runs, `REPORTS_INTERACTIVE_TIMEOUT_MS`), `job` 120 s (exports, schedules). */
export function readOpts(kind: 'tile' | 'interactive' | 'job', opts: { fresh?: boolean } = {}): ReadOpts {
  const deadlineMs =
    kind === 'tile'
      ? LIMITS.todayTileDeadlineMs
      : kind === 'job'
        ? env().REPORTS_JOB_TIMEOUT_MS
        : env().REPORTS_INTERACTIVE_TIMEOUT_MS;
  // BR-24-37: the replica only when configured and the caller did not ask for fresh data
  return { deadlineMs, replica: Boolean(env().DB_REPLICA_URL) && !opts.fresh };
}

/** A timeout raised by module 24 itself (`withDeadline`). */
export class ReportsTimeoutError extends Error {
  constructor(public readonly deadlineMs: number) {
    super(`Report read exceeded ${deadlineMs} ms`);
    this.name = 'ReportsTimeoutError';
  }
}
/** README D9: the four owner `ReadTimeoutError` classes, module 16's plain error and our own. */
export function isReadTimeout(err: unknown): boolean {
  if (
    err instanceof GateTimeout ||
    err instanceof BillingTimeout ||
    err instanceof AccountsTimeout ||
    err instanceof ResidentsTimeout ||
    err instanceof ReportsTimeoutError
  )
    return true;
  return err instanceof Error && /deadline exceeded|ReadTimeout/i.test(`${err.name} ${err.message}`);
}
export const reportTimeout = (): AppError =>
  new AppError(504, ERR.timeout, 'This is taking too long. Narrow the date range.');

/** Races a reader that has no deadline of its own (the query finishes in the background). */
export async function withDeadline<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ReportsTimeoutError(ms)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Runs one reader call with a deadline; any timeout becomes `504 REPORT_TIMEOUT`, other errors pass through. */
export async function read<T>(fn: () => Promise<T>, deadlineMs: number): Promise<T> {
  try {
    return await withDeadline(fn(), deadlineMs);
  } catch (err) {
    if (isReadTimeout(err)) throw reportTimeout();
    throw err;
  }
}
