import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, sequelize, UnitLedgerEntry } from '../../../src/models';
import { drainQueues } from '../../../src/lib/queue';
import { setNow } from '../../../src/lib/clock';
import { setBillingPorts } from '../../../src/modules/billing/billing.ports';
import { settleInput } from '../../../src/modules/payments/payments.settle';
import { reversePaymentCore } from '../../../src/modules/payments/payments.reverse.core';
import { moneyTx } from '../../../src/modules/payments/payments.shared';
import { reverseEntry } from '../../../src/modules/accounts/accounts.engine';
import { ensureBooks } from '../../../src/modules/accounts/accounts.chart';
import { resetReaders } from '../../../src/modules/reports/reports.readers';
import { runChecks, setRecheckDelayMs } from '../../../src/modules/reports/reports.checks.service';
import type { CheckDto } from '../../../src/modules/reports/reports.types';
import type { Ctx } from '../../../src/types/context';
import { mkInvoice, offline, paymentsWorld, resetPayments, sysCtx } from '../../helpers/payments';
import { addBankLedger, addCollectionBank, fundIdByType, post, useRealJournal } from '../../helpers/accounts';
import { expenseRow } from '../../helpers/accounts.reports';

/**
 * Part 24.5 T24-30…37 on real books: modules 11, 12 and 13 post through the real journal engine (invoices, bank / cash receipts, an
 * advance, a reversed payment, expenses with GST and TDS, a reversed expense, two funds with a transfer). Every check must PASS; then one
 * unit ledger row is corrupted and R2 FAILs by exactly that amount (T24-31). Clock: 2026-11-04 IST (module 11 helpers).
 */
afterAll(async () => {
  await drainQueues();
  await closeDb();
});
beforeEach(async () => {
  await resetPayments();
  setBillingPorts();
  useRealJournal();
  resetReaders();
  setRecheckDelayMs(10);
});

const byId = (checks: CheckDto[]) => Object.fromEntries(checks.map(c => [c.id, c]));
const line = (code: string, d: number, c: number, fundId?: number) => ({
  ledgerAccountCode: code,
  debitPaise: d,
  creditPaise: c,
  ...(fundId ? { fundId } : {}),
});

async function books() {
  const w = await paymentsWorld({ flats: 3 });
  const sid = w.society.id!;
  const ctx = {
    ...sysCtx(w),
    user: {
      id: w.user.id,
      name: 'Treasurer',
      mobile: null,
      email: null,
      platformRoleId: null,
      status: 'ACTIVE',
    },
  } as Ctx;
  await sequelize.transaction(t => ensureBooks(t, sid));
  const bank = await addBankLedger(sid);
  await addCollectionBank(sid, Number(bank.id));
  // invoices (due dates must be in the future when issued; the clock moves to 2027-02-08 below: 50 and 96 days late)
  await mkInvoice(w, 0, 500_000, '2026-11-10');
  await mkInvoice(w, 1, 300_000, '2026-12-20');
  await mkInvoice(w, 2, 200_000, '2026-11-04');
  const pay = (unit: number, amount: number, o: Record<string, unknown> = {}) =>
    moneyTx(t => settleInput(sysCtx(w), offline(w, unit, amount, o as never), t));
  // 20 receipts would add nothing new; a bank receipt with an advance, a cash receipt, a part payment and one reversed payment
  await pay(0, 520_000);
  await pay(1, 100_000, { method: 'CASH', referenceNo: null, referenceKey: null, paymentDate: '2026-10-20' });
  await pay(2, 50_000, { paymentDate: '2026-10-25' });
  const rev = await pay(2, 30_000, { paymentDate: '2026-11-01' });
  await moneyTx(t =>
    reversePaymentCore(
      sysCtx(w),
      Number(rev.payment.id),
      { newStatus: 'REVERSED', reason: 'entered twice' },
      t,
    ),
  );
  // expenses: GST 18,000 and TDS 20,000 (bank pays 98,000), a fund-tagged repair, and a reversed one
  const sinking = await fundIdByType(sid, 'SINKING');
  const repair = await fundIdByType(sid, 'REPAIR');
  await post(ctx, {
    date: '2026-10-05',
    voucherType: 'JOURNAL',
    refType: 'fund_contribution',
    refId: 1,
    narration: 'Sinking fund contribution',
    lines: [line('1110-001', 300_000, 0), line('2410', 0, 300_000)],
  });
  await post(ctx, {
    date: '2026-10-06',
    voucherType: 'JOURNAL',
    refType: 'fund_transfer',
    refId: 1,
    narration: 'Sinking to repair',
    lines: [line('2410', 50_000, 0), line('2420', 0, 50_000)],
  });
  const c = await post(ctx, {
    date: '2026-10-15',
    voucherType: 'PAYMENT',
    refType: 'expense',
    refId: 'C',
    narration: 'Lift AMC',
    lines: [
      line('5330', 100_000, 0),
      line('1410', 18_000, 0),
      line('1110-001', 0, 98_000),
      line('2140', 0, 20_000),
    ],
  });
  const i = await post(ctx, {
    date: '2026-10-16',
    voucherType: 'PAYMENT',
    refType: 'expense',
    refId: 'I',
    narration: 'Repair from the repair fund',
    lines: [line('5330', 25_000, 0, repair), line('1110-001', 0, 25_000)],
  });
  const x = await post(ctx, {
    date: '2026-10-17',
    voucherType: 'PAYMENT',
    refType: 'expense',
    refId: 'X',
    narration: 'Paid twice',
    lines: [line('5330', 30_000, 0), line('1110-001', 0, 30_000)],
  });
  await sequelize.transaction(t => reverseEntry(ctx, x.id, { date: '2026-10-20', reason: 'Paid twice' }, t));
  const bankId = Number(bank.id);
  await expenseRow(sid, w.user.id, {
    journalEntryId: c.id,
    date: '2026-10-15',
    gross: 118_000,
    gst: 18_000,
    tds: 20_000,
    section: '194C',
    bankLedgerId: bankId,
  });
  await expenseRow(sid, w.user.id, {
    journalEntryId: i.id,
    date: '2026-10-16',
    gross: 25_000,
    fundId: repair,
    bankLedgerId: bankId,
  });
  await expenseRow(sid, w.user.id, {
    journalEntryId: x.id,
    date: '2026-10-17',
    gross: 30_000,
    status: 'REVERSED',
    bankLedgerId: bankId,
  });
  // three months later: a receipt in the last 30 days and one reversed inside the window
  setNow('2027-02-08T04:30:00Z');
  await pay(1, 10_000, { paymentDate: '2027-02-05' });
  const late = await pay(2, 5_000, { paymentDate: '2027-02-06' });
  await moneyTx(t =>
    reversePaymentCore(sysCtx(w), Number(late.payment.id), { newStatus: 'REVERSED', reason: 'bounced' }, t),
  );
  return { w, sid, sinking, repair };
}

describe('reconciliation on real books (T24-30 … T24-37)', () => {
  it('R1–R9 PASS with the expected figures; R2 FAILs by the corrupted amount (T24-31)', async () => {
    const { sid } = await books();
    const res = await runChecks(sid, 'Asia/Kolkata');
    const c = byId(res.checks);
    for (const x of res.checks) expect([x.id, x.status, x.reason]).toEqual([x.id, 'PASS', undefined]);
    expect(res.overall).toBe('PASS');
    // T24-30 R1: bank 520,000 + 50,000 + 300,000 − 98,000 − 25,000 + 10,000 (reversed ones net 0) and cash 100,000
    expect(c.R1).toMatchObject({ leftPaise: 857_000, rightPaise: 857_000, differencePaise: 0 });
    // T24-31 R2 / T24-32 R3: open 300,000 − 110,000 and 200,000 − 50,000; advance 20,000
    expect(c.R3.leftPaise).toBe(340_000);
    expect(c.R2.leftPaise).toBe(320_000);
    // T24-33 R4 (last 30 days): 10,000; the payment reversed in the window counts on neither side
    expect(c.R4).toMatchObject({ leftPaise: 10_000, rightPaise: 10_000 });
    // T24-34 R5: cash book closing across five month ends equals bank + cash
    expect(c.R5.leftPaise).toBe(857_000);
    // T24-35 R6 buckets and R7 expenses (118,000 + 25,000; the reversed one is out)
    expect(c.R6.details).toEqual([
      { bucket: '1_30', leftPaise: 0, rightPaise: 0 },
      { bucket: '31_60', leftPaise: 190_000, rightPaise: 190_000 },
      { bucket: '61_90', leftPaise: 0, rightPaise: 0 },
      { bucket: '91_plus', leftPaise: 150_000, rightPaise: 150_000 },
    ]);
    expect(c.R7).toMatchObject({ leftPaise: 143_000, rightPaise: 143_000 });
    // T24-36 R8: every fund statement closing equals its balance (sinking 250,000, repair 50,000 − 25,000 spent)
    const funds = Object.fromEntries(
      (c.R8.details as { name: string; leftPaise: number }[]).map(d => [d.name, d.leftPaise]),
    );
    expect(funds['Sinking fund']).toBe(250_000);
    // T24-37 R9 tiles
    expect((c.R9.details as { tile: string; leftPaise: number }[]).map(d => [d.tile, d.leftPaise])).toEqual([
      ['collection.month_collected_paise', 0],
      ['dues.outstanding_paise', 340_000],
      ['issues.open', 0],
    ]);

    // T24-31: corrupt one unit ledger row in the test database
    const row = (await UnitLedgerEntry.findOne({ where: { societyId: sid }, order: [['id', 'ASC']] }))!;
    await sequelize.query('UPDATE unit_ledger_entries SET debitPaise = debitPaise + 777 WHERE id = ?', {
      replacements: [row.id],
    });
    const bad = byId((await runChecks(sid, 'Asia/Kolkata', ['R2'])).checks);
    expect(bad.R2).toMatchObject({ status: 'FAIL', differencePaise: 777 });
  });
});
