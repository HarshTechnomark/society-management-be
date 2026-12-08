import { sequelize, Society } from '../../models';
import { now } from '../../lib/clock';
import { kv } from '../../lib/kv';
import { logger } from '../../lib/logger';
import { notify } from '../../lib/notify';
import { audit } from '../../utils/audit';
import { AppError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { members } from '../access-control/access-control.public';
import { featureAllowed, getEntitlements } from '../subscriptions/entitlements.service';
import {
  AUDIT,
  CHECK_IDS,
  ENT,
  ENTITY,
  ERR,
  KV_RECON_NOTIFIED,
  LIMITS,
  NOTIFY,
  RECHECK_DELAY_MS,
  RECON_NOTIFY_ROLES,
  type CheckId,
  type CheckReason,
} from './reports.constants';
import { addDaysTo, fyOf, societyToday } from './reports.dates';
import { adminEmailLink, CHECKS_LINK } from './reports.links';
import {
  isReadTimeout,
  read,
  readers,
  readOpts,
  reportTimeout,
  ReportsTimeoutError,
  withDeadline,
  type ReadOpts,
} from './reports.readers';
import type { CheckDto, ReconciliationDto } from './reports.types';

/**
 * Part 24.5: reconciliation checks R1–R9 (5.9 BR-24-46, 8.9, edge case 14). Both sides are recomputed from the owner functions through
 * `readers()` on the primary database (never the replica, never cached) and compared as integers (tolerance 0 paise). A FAIL is
 * confirmed by a second read `RECHECK_DELAY_MS` later (two-pass); a check whose plan feature is missing is SKIPPED; a source error is
 * ERROR (a failure for the nightly notice). Reason codes: `CHECK_REASONS` in `reports.constants.ts`.
 */

const n = (v: unknown): number => Number(v ?? 0);
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

let recheckDelayMs: number = RECHECK_DELAY_MS;
let runLimitMs: number = LIMITS.reconciliationRunMs;
/** Test hooks: the edge case 14 delay (5 s) and the 30 s run limit of 8.9; `null` restores the default. */
export function setRecheckDelayMs(ms: number | null): void {
  recheckDelayMs = ms ?? RECHECK_DELAY_MS;
}
export function setReconcileRunMs(ms: number | null): void {
  runLimitMs = ms ?? LIMITS.reconciliationRunMs;
}

interface Env {
  societyId: number;
  today: string;
  month: string;
  fy: { from: string; to: string };
  o: ReadOpts;
  /** Reads shared by several checks of one pass (trial balance, balance, summary, ageing) are made once per pass. */
  memo<T>(key: string, fn: () => Promise<T>): Promise<T>;
}
type Outcome = Pick<
  CheckDto,
  'status' | 'leftPaise' | 'rightPaise' | 'differencePaise' | 'details' | 'reason'
>;
interface CheckDef {
  name: string;
  owners: { left: string; right: string };
  reportKey: string | null;
  /** Plan feature the check needs (SKIPPED with `FEATURE_NOT_IN_PLAN` without it). */
  feature?: string;
  run(env: Env): Promise<Outcome>;
}

const compare = (left: number, right: number): Outcome => ({
  status: left === right ? 'PASS' : 'FAIL',
  leftPaise: left,
  rightPaise: right,
  differencePaise: left - right,
});
/** A detail check: FAIL when any row differs; the sides are the sums of the rows. */
const compareRows = (
  rows: (Record<string, unknown> & { leftPaise: number; rightPaise: number })[],
): Outcome => {
  const left = sum(rows.map(r => r.leftPaise));
  const right = sum(rows.map(r => r.rightPaise));
  return {
    status: rows.every(r => r.leftPaise === r.rightPaise) ? 'PASS' : 'FAIL',
    leftPaise: left,
    rightPaise: right,
    differencePaise: left - right,
    details: rows,
  };
};

// ------------------------------------------------------------------ shared reads
interface TbLeaf {
  id: number;
  code: string;
  net: number;
}
/** Leaf rows of module 13's trial balance at `today` (net = debit − credit), zero rows included. */
const trialBalance = (e: Env): Promise<TbLeaf[]> =>
  e.memo('tb', async () => {
    const r = await read(
      () =>
        readers().accountReports.run(
          e.societyId,
          'trial-balance',
          { asOf: e.today, level: 9, includeZero: true },
          e.o,
        ),
      e.o.deadlineMs,
    );
    return r.rows
      .filter(x => !x.isGroup)
      .map(x => ({
        id: n(x.ledgerAccountId),
        code: String(x.code),
        net: n(x.debitPaise) - n(x.creditPaise),
      }));
  });
const balanceOf = (e: Env) =>
  e.memo('balance', () => read(() => readers().balance.get(e.societyId), e.o.deadlineMs));
const summaryOf = (e: Env) =>
  e.memo('summary', () =>
    read(() => readers().billingReports.summary(e.societyId, e.month, e.o), e.o.deadlineMs),
  );
const ageingOf = (e: Env) =>
  e.memo('ageing', () =>
    read(
      () =>
        readers().billingReports.ageingByUnit(
          e.societyId,
          e.today,
          { page: 1, limit: 1, sortDir: 'asc', sortBy: 'unitLabel' },
          e.o,
        ),
      e.o.deadlineMs,
    ),
  );
const isBankCode = (c: string) => c === '1110' || c.startsWith('1110-');
const netOf = (tb: TbLeaf[], pred: (code: string) => boolean) =>
  sum(tb.filter(l => pred(l.code)).map(l => l.net));

interface GlLine {
  entryId: number;
  debitPaise: number;
  creditPaise: number;
  refType: string;
  refId: string;
  code: string;
}
/** Every general-ledger line of one leaf ledger in `from..to` (module 13 pages of 1,000). */
async function glLines(e: Env, leaf: TbLeaf, from: string, to: string): Promise<GlLine[]> {
  const out: GlLine[] = [];
  for (let page = 1; ; page++) {
    const r = await read(
      () =>
        readers().accountReports.run(
          e.societyId,
          'general-ledger',
          { ledgerAccountId: leaf.id, from, to, page, limit: LIMITS.readerPageMax },
          e.o,
        ),
      e.o.deadlineMs,
    );
    for (const x of r.rows)
      out.push({
        entryId: n(x.entryId),
        debitPaise: n(x.debitPaise),
        creditPaise: n(x.creditPaise),
        refType: String(x.refType ?? ''),
        refId: String(x.refId ?? ''),
        code: leaf.code,
      });
    if (!r.rows.length || out.length >= r.total) return out;
  }
}
async function glOf(e: Env, pred: (code: string) => boolean, from: string, to: string): Promise<GlLine[]> {
  const out: GlLine[] = [];
  for (const leaf of (await trialBalance(e)).filter(l => pred(l.code)))
    out.push(...(await glLines(e, leaf, from, to)));
  return out;
}

function nextMonth(month: string): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
}

// ------------------------------------------------------------------ R1–R9 (5.9 table)
const MONEY_CODES = new Set(['1120', '1130', '1140', '1150']);
const RECEIPT_CODES = new Set(['1120', '1140', '1150']);
const CASH_BOOK_CODES = new Set(['1120', '1130']);
const TDS_PAYABLE = '2140';

export const CHECKS: Record<CheckId, CheckDef> = {
  R1: {
    name: 'Society balance equals money ledgers',
    owners: { left: 'Module 13 society balance', right: 'Module 13 trial balance (money ledgers)' },
    reportKey: 'finance.trial_balance',
    feature: ENT.liveSocietyBalance,
    async run(e) {
      const b = await balanceOf(e);
      const out = compare(
        b.totalPaise,
        netOf(await trialBalance(e), c => isBankCode(c) || MONEY_CODES.has(c)),
      );
      const parts = b.inBankPaise + b.clearingPaise + b.cashPaise + b.chequesPaise;
      return parts === b.totalPaise ? out : { ...out, status: 'FAIL', reason: 'BALANCE_PARTS_MISMATCH' };
    },
  },
  R2: {
    name: "Members' receivable equals unit ledgers",
    owners: { left: 'Module 11 unit ledgers', right: 'Module 13 receivable less advances' },
    reportKey: 'finance.trial_balance',
    async run(e) {
      const units = await read(() => readers().units.listActive(e.societyId), e.o.deadlineMs);
      let left = 0;
      for (const u of units)
        left += await read(() => readers().unitLedger.balance(e.societyId, n(u.id)), e.o.deadlineMs);
      const tb = await trialBalance(e);
      // 1300 net debit minus 2210 net credit: both nets as debit − credit, so a plain sum
      return compare(left, netOf(tb, c => c === '1300') + netOf(tb, c => c === '2210'));
    },
  },
  R3: {
    name: 'Open invoices equal receivable',
    owners: { left: 'Module 11 open invoices', right: 'Module 13 members receivable' },
    reportKey: 'finance.ageing_by_unit',
    async run(e) {
      const s = await summaryOf(e);
      return compare(
        s.outstandingPaise,
        netOf(await trialBalance(e), c => c === '1300'),
      );
    },
  },
  R4: {
    name: 'Receipts equal payments',
    owners: { left: 'Module 12 payments', right: 'Module 13 receipt ledgers' },
    reportKey: 'finance.payments_register',
    async run(e) {
      const from = addDaysTo(e.today, -29);
      const s = await read(
        () => readers().paymentsReports.summary(e.societyId, from, e.today, e.o),
        e.o.deadlineMs,
      );
      const lines = await glOf(e, c => isBankCode(c) || RECEIPT_CODES.has(c), from, e.today);
      // the window's receipts as booked: debits of `payment` journals, less the mirrors (`payment_reversal`) of those same payments
      const paid = new Map<string, number>();
      for (const l of lines)
        if (l.refType === 'payment')
          paid.set(l.refId, (paid.get(l.refId) ?? 0) + l.debitPaise - l.creditPaise);
      for (const l of lines)
        if (l.refType === 'payment_reversal' && paid.has(l.refId))
          paid.set(l.refId, paid.get(l.refId)! + l.debitPaise - l.creditPaise);
      return compare(n(s.receivedPaise), sum([...paid.values()]));
    },
  },
  R5: {
    name: 'Cash-book closing equals society balance',
    owners: { left: 'Module 13 cash book', right: 'Module 13 society balance (bank and cash)' },
    reportKey: 'finance.income_vs_expense',
    feature: ENT.simpleCashBook,
    async run(e) {
      const cb = await read(
        () => readers().cashBook.monthlyTotals(e.societyId, e.fy.from, e.today, e.o),
        e.o.deadlineMs,
      );
      const left = cb.rows.length ? cb.rows[cb.rows.length - 1]!.closingPaise : 0;
      const b = await balanceOf(e);
      // module 13's cash book covers the BANK, CASH and PETTY_CASH ledgers (README part 24.5 deviation 1)
      return compare(left, b.inBankPaise + b.cashPaise);
    },
  },
  R6: {
    name: 'Ageing equals billing summary',
    owners: { left: 'Ageing by flat (module 11)', right: 'Module 11 billing summary' },
    reportKey: 'finance.ageing_by_unit',
    async run(e) {
      const a = await ageingOf(e);
      const s = await summaryOf(e);
      const bucket = (k: string) => n(s.ageing.find(x => x.bucket === k)?.amountPaise);
      return compareRows([
        { bucket: '1_30', leftPaise: a.totals.d1_30Paise, rightPaise: bucket('0_30') },
        { bucket: '31_60', leftPaise: a.totals.d31_60Paise, rightPaise: bucket('31_60') },
        { bucket: '61_90', leftPaise: a.totals.d61_90Paise, rightPaise: bucket('61_90') },
        { bucket: '91_plus', leftPaise: a.totals.d91PlusPaise, rightPaise: bucket('90_PLUS') },
      ]);
    },
  },
  R7: {
    name: 'Expenses by head equal cash-book out',
    owners: { left: 'Module 13 expenses by head', right: 'Module 13 cash book (expense payments)' },
    reportKey: 'finance.expense_by_head',
    feature: ENT.simpleCashBook,
    async run(e) {
      const x = await read(
        () =>
          readers().expenseReports.byHead(
            e.societyId,
            { from: e.fy.from, to: e.today, page: 1, limit: 1 },
            e.o,
          ),
        e.o.deadlineMs,
      );
      // gross paid by each `expense` journal of the range: money-ledger credits plus the TDS held back (an expense pays net of TDS);
      // a reversal (money back in) counts negative, so an expense reversed in the range nets to 0 and one booked before it is ignored
      const lines = await glOf(
        e,
        c => isBankCode(c) || CASH_BOOK_CODES.has(c) || c === TDS_PAYABLE,
        e.fy.from,
        e.today,
      );
      const byEntry = new Map<number, { refId: string; cashNet: number; out: number; back: number }>();
      for (const l of lines) {
        if (l.refType !== 'expense') continue;
        const v = byEntry.get(l.entryId) ?? { refId: l.refId, cashNet: 0, out: 0, back: 0 };
        if (l.code !== TDS_PAYABLE) v.cashNet += l.creditPaise - l.debitPaise;
        // a payment: money and TDS held back are credits; its reversal: the same amounts as debits
        v.out += l.creditPaise;
        v.back += l.debitPaise;
        byEntry.set(l.entryId, v);
      }
      const byExpense = new Map<string, number>();
      for (const v of byEntry.values()) {
        const amount = v.cashNet >= 0 ? v.out : -v.back;
        byExpense.set(v.refId, (byExpense.get(v.refId) ?? 0) + amount);
      }
      return compare(n(x.totals.amountPaise), sum([...byExpense.values()].map(a => Math.max(0, a))));
    },
  },
  R8: {
    name: 'Fund statements equal fund balances',
    owners: { left: 'Module 13 fund statements', right: 'Module 13 fund balances' },
    reportKey: 'finance.fund_statement',
    feature: ENT.fundBalances,
    async run(e) {
      const b = await balanceOf(e);
      // edge case 13: only the active funds listed by `balance.get().funds`
      if (!b.funds.length) return { status: 'SKIPPED', reason: 'NO_FUNDS' };
      const rows = [];
      for (const f of b.funds) {
        const st = await read(
          () => readers().accountReports.fundStatement(e.societyId, f.id, e.fy.from, e.today, e.o),
          e.o.deadlineMs,
        );
        rows.push({
          fundId: f.id,
          name: f.name,
          leftPaise: st.totals.closingPaise,
          rightPaise: f.balancePaise,
        });
      }
      return compareRows(rows);
    },
  },
  R9: {
    name: 'Tiles equal reports',
    owners: { left: 'Today tiles', right: 'Reports (collection summary, ageing, helpdesk)' },
    reportKey: 'finance.collection_summary',
    async run(e) {
      // left: the tile sources of 5.5; right: the report readers behind the drills
      const s = await summaryOf(e);
      const tileOpen = await read(() => readers().helpdeskReports.openCounts(e.societyId), e.o.deadlineMs);
      const cs = await read(
        () =>
          readers().billingReports.collectionSummary(
            e.societyId,
            {
              from: `${e.month}-01`,
              to: addDaysTo(`${nextMonth(e.month)}-01`, -1),
              groupBy: 'month',
              sortBy: 'group',
              sortDir: 'asc',
              page: 1,
              limit: LIMITS.pageMax,
            },
            e.o,
          ),
        e.o.deadlineMs,
      );
      const a = await ageingOf(e);
      const reportOpen = await read(() => readers().helpdeskReports.openCounts(e.societyId), e.o.deadlineMs);
      return compareRows([
        {
          tile: 'collection.month_collected_paise',
          leftPaise: s.collectedPaise,
          rightPaise: n(cs.rows.find(r => r.group === e.month)?.collectedPaise),
        },
        { tile: 'dues.outstanding_paise', leftPaise: s.outstandingPaise, rightPaise: a.totals.totalPaise },
        { tile: 'issues.open', leftPaise: tileOpen.open, rightPaise: reportOpen.open },
      ]);
    },
  },
};

// ------------------------------------------------------------------ runner
const errorReason = (err: unknown): CheckReason =>
  isReadTimeout(err) || (err instanceof AppError && err.code === ERR.timeout)
    ? 'REPORT_TIMEOUT'
    : 'SOURCE_ERROR';

async function runPass(
  societyId: number,
  today: string,
  ids: readonly CheckId[],
  o: ReadOpts,
): Promise<CheckDto[]> {
  const ent = await getEntitlements(societyId);
  const memo = new Map<string, Promise<unknown>>();
  const env: Env = {
    societyId,
    today,
    month: today.slice(0, 7),
    fy: fyOf(today),
    o,
    memo: <T>(key: string, fn: () => Promise<T>) => {
      if (!memo.has(key)) memo.set(key, fn());
      return memo.get(key) as Promise<T>;
    },
  };
  const out: CheckDto[] = [];
  for (const id of ids) {
    const def = CHECKS[id];
    const head = { id, name: def.name, owners: def.owners, reportKey: def.reportKey };
    if (def.feature && !featureAllowed(ent, def.feature, 'read')) {
      out.push({ ...head, status: 'SKIPPED', reason: 'FEATURE_NOT_IN_PLAN' });
      continue;
    }
    try {
      out.push({ ...head, ...(await def.run(env)) });
    } catch (err) {
      const reason = errorReason(err);
      logger.warn({ err, societyId, check: id, reason }, 'reconciliation check errored');
      out.push({ ...head, status: 'ERROR', reason });
    }
  }
  return out;
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

/**
 * Runs the checks of a society (route 25 and the nightly job). A FAIL of the first pass is read again after `RECHECK_DELAY_MS` and only
 * a second FAIL is reported (edge case 14); the second reading's figures are returned.
 */
export async function runChecks(
  societyId: number,
  timezone: string,
  ids: readonly CheckId[] = CHECK_IDS,
  kind: 'interactive' | 'job' = 'interactive',
): Promise<ReconciliationDto> {
  const today = societyToday(timezone, now());
  // BR-24-37: both sides on the primary database
  const o: ReadOpts = { deadlineMs: readOpts(kind).deadlineMs, replica: false };
  let checks = await runPass(societyId, today, ids, o);
  const failed = checks.filter(c => c.status === 'FAIL').map(c => c.id);
  if (failed.length) {
    await sleep(recheckDelayMs);
    const again = new Map((await runPass(societyId, today, failed, o)).map(c => [c.id, c]));
    checks = checks.map(c => again.get(c.id) ?? c);
  }
  return {
    generatedAt: now().toISOString(),
    asOf: today,
    overall: checks.some(c => c.status === 'FAIL' || c.status === 'ERROR') ? 'FAIL' : 'PASS',
    checks,
  };
}

/** Route 25 (8.9): optional `check` filter (repeatable, catalogue order kept); the whole run is limited to 30 s (`504 REPORT_TIMEOUT`). */
export async function reconcile(ctx: Ctx, q: { check?: CheckId[] }): Promise<ReconciliationDto> {
  const society = ctx.society!;
  const wanted = new Set(q.check?.length ? q.check : CHECK_IDS);
  const ids = CHECK_IDS.filter(id => wanted.has(id));
  try {
    return await withDeadline(runChecks(society.id, society.timezone, ids, 'interactive'), runLimitMs);
  } catch (err) {
    if (err instanceof ReportsTimeoutError) throw reportTimeout();
    throw err;
  }
}

// ------------------------------------------------------------------ nightly job (9.1 `reports:reconcile`)
async function recipients(societyId: number): Promise<{ userId: number }[]> {
  const rows = await members.listForSociety(societyId, {
    roleKeys: [...RECON_NOTIFY_ROLES],
    statuses: ['ACTIVE'],
  });
  return [...new Set(rows.map(r => Number(r.userId)))].map(userId => ({ userId }));
}

/**
 * Job body: runs R1–R9; on any FAIL or ERROR logs `error` with tag `RECON`, and once per society-local day audits
 * `reports.reconciliation.failed` and notifies Treasurer and Chairman (`reports.reconciliation_failed`, `dedupeKey = recon:<id>:<date>`).
 * Nothing is corrected (BR-24-46). Returns the result (tests).
 */
export async function reconcileJob(societyId: number): Promise<ReconciliationDto | null> {
  const s = await Society.findByPk(societyId);
  if (!s) return null;
  const timezone = (s.timezone as string | undefined) || 'Asia/Kolkata';
  const res = await runChecks(societyId, timezone, CHECK_IDS, 'job');
  const failed = res.checks.filter(c => c.status === 'FAIL' || c.status === 'ERROR');
  if (!failed.length) return res;
  const failedChecks = failed.map(c => c.id);
  logger.error(
    {
      tag: 'RECON',
      societyId,
      asOf: res.asOf,
      failed: failed.map(c => ({
        id: c.id,
        status: c.status,
        differencePaise: c.differencePaise,
        reason: c.reason,
      })),
    },
    'reconciliation checks failed',
  );
  if (!(await kv().setIfAbsent(KV_RECON_NOTIFIED(societyId, res.asOf), '1', 2 * 86_400))) return res;
  const ctx: Ctx = {
    requestId: 'reports-reconcile',
    ip: '',
    userAgent: '',
    permissions: new Set(),
    unitIds: [],
    unitLinks: [],
    actorRoleKey: 'system',
  };
  const to = await recipients(societyId);
  await sequelize.transaction(async t => {
    await audit(
      ctx,
      {
        societyId,
        action: AUDIT.reconciliationFailed,
        entityType: ENTITY.reconciliation,
        entityId: res.asOf,
        entityLabel: `Reconciliation ${res.asOf}`,
        after: { failedChecks, asOf: res.asOf },
      },
      t,
    );
    t.afterCommit(async () => {
      if (!to.length) return;
      try {
        await notify(
          NOTIFY.reconciliationFailed,
          to,
          {
            // the template variable is a string (section 10), not the id array
            failedChecks: failedChecks.join(', '),
            link: CHECKS_LINK,
            emailLink: adminEmailLink(CHECKS_LINK),
          },
          {
            societyId,
            dedupeKey: `recon:${societyId}:${res.asOf}`,
          } as never,
        );
      } catch (err) {
        logger.error({ err, societyId }, 'reconciliation notice failed');
      }
    });
  });
  return res;
}
