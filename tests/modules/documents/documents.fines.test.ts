import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AuditLog,
  BillingNote,
  Invoice,
  RuleViolation,
  SocietyRule,
  closeDb,
  sequelize,
} from '../../../src/models';
import { invoices, setBillingPorts } from '../../../src/modules/billing/billing.public';
import { JOBS } from '../../../src/modules/documents/documents.constants';
import { runDocumentsJob } from '../../../src/modules/documents/documents.jobs';
import { ruleViolations } from '../../../src/modules/documents/documents.public';
import { wireDocumentsPorts } from '../../../src/modules/documents/documents.wire';
import { part3Ports, setResidentPart3Ports } from '../../../src/modules/residents/residents.part3.ports';
import { idem } from '../../helpers/access';
import { payInvoice } from '../../helpers/amenities-booking';
import { decideOver, ensureSystemUser, requestOf } from '../../helpers/approvals-decide';
import { docWorld, makeViolation, resetDocuments, type DocWorld } from '../../helpers/documents';
import {
  decideV,
  fineRule,
  inboxOf,
  notice,
  noticeLapsed,
  report,
  setRuleSetting,
  settle,
  sysCtx,
  version,
} from '../../helpers/documents-rules';

/** Part 23.4 decisions, fines, appeals, waivers, the sync-fines job and `ruleViolations.create` (BR-23-51, 54..59; T23-37..41, 43). */
afterAll(closeDb);

let w: DocWorld;
beforeEach(async () => {
  await resetDocuments();
  await ensureSystemUser();
  setBillingPorts();
  w = await docWorld();
});
const o1 = () => w.owners[0]!;
const row = (id: number) => RuleViolation.findByPk(id).then(r => r!);
/** Reported by the secretary, noticed, reply date passed: ready for a fine by the chairman. */
async function ready(unitId = o1().unitId, ruleKey = 'QUIET'): Promise<number> {
  const v = await report(w, ruleKey, { unitId });
  await notice(w, v.id);
  await noticeLapsed(v.id);
  return v.id;
}
async function fined(o: { finePaise?: number } = {}): Promise<number> {
  const id = await ready();
  const r = await decideV(w, id, { decision: 'FINE', ...o });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return id;
}

describe('decision guards (BR-23-54, T23-37)', () => {
  it('FINE needs a notice, then the reply or the reply date, or a held hearing; first offence warning; not fineable; maker-checker', async () => {
    await fineRule(w);
    const v = await report(w, 'QUIET');
    const noNotice = await decideV(w, v.id, { decision: 'FINE' });
    expect([noNotice.status, noNotice.body.code]).toEqual([422, 'NOTICE_REQUIRED']);
    await notice(w, v.id);
    const running = await decideV(w, v.id, { decision: 'FINE' });
    expect([running.status, running.body.code]).toEqual([422, 'NOTICE_PERIOD_RUNNING']);
    await w.secretary.c('post', `/rule-violations/${v.id}/hearing`, { hearingAt: '2026-12-10T13:30:00Z' });
    const notHeld = await decideV(w, v.id, { decision: 'FINE' });
    expect([notHeld.status, notHeld.body.code]).toEqual([422, 'HEARING_NOT_HELD']);
    await RuleViolation.update({ hearingAt: new Date('2026-12-07T03:00:00Z') } as never, {
      where: { id: v.id },
    });
    const ok = await decideV(w, v.id, { decision: 'FINE' });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    // a recorded response also ends the notice period
    const v2 = await report(w, 'QUIET', { unitId: w.owners[1]!.unitId });
    await notice(w, v2.id);
    await w.secretary.c('post', `/rule-violations/${v2.id}/response`, { text: 'We are sorry about it' });
    expect((await decideV(w, v2.id, { decision: 'FINE' })).status).toBe(200);
    // the reporter cannot decide
    const own = await report(w, 'QUIET', { by: { c: w.c } as never });
    const mine = await decideV(w, own.id, { decision: 'WARN' });
    expect([mine.status, mine.body.code]).toEqual([409, 'MAKER_CHECKER_VIOLATION']);
    // stale version
    const stale = await w.c(
      'post',
      `/rule-violations/${own.id}/decision`,
      { version: 9, decision: 'WARN' },
      { headers: idem() },
    );
    expect(stale.status).toBe(409);
  });

  it('first offence warning only, then WARN; a rule without fines → 422 RULE_NOT_FINEABLE; DISMISS needs a reason; final states refuse decisions', async () => {
    await fineRule(w, { firstOffenceWarning: true });
    await fineRule(w, { ruleKey: 'LITTER', isFineable: false, defaultFinePaise: 0, maxFinePaise: 0 });
    const id = await ready();
    // the view suggests offence 1 and no fine (a warning)
    expect((await w.c('get', `/rule-violations/${id}`)).body.data).toMatchObject({
      offenceNo: null,
      suggestedOffenceNo: 1,
      suggestedFinePaise: null,
    });
    const first = await decideV(w, id, { decision: 'FINE' });
    expect([first.status, first.body.code]).toEqual([422, 'FIRST_OFFENCE_WARNING_ONLY']);
    const warn = await decideV(w, id, { decision: 'WARN' });
    expect(warn.status).toBe(200);
    expect(warn.body.data).toMatchObject({
      status: 'WARNED',
      decision: 'WARN',
      offenceNo: 1,
      decidedOn: '2026-12-07',
    });
    expect(await inboxOf(o1().userId, 'rules.warning_issued')).toHaveLength(1);
    const again = await decideV(w, id, { decision: 'DISMISS', decisionNote: 'Changed our mind' });
    expect([again.status, again.body.code]).toEqual([409, 'INVALID_STATE']);
    // the second offence can be fined
    const id2 = await ready();
    expect((await w.c('get', `/rule-violations/${id2}`)).body.data).toMatchObject({
      suggestedOffenceNo: 2,
      suggestedFinePaise: 50_000,
    });
    expect((await decideV(w, id2, { decision: 'FINE' })).body.data).toMatchObject({
      status: 'FINED',
      offenceNo: 2,
    });
    const l = await ready(o1().unitId, 'LITTER');
    const nf = await decideV(w, l, { decision: 'FINE' });
    expect([nf.status, nf.body.code]).toEqual([422, 'RULE_NOT_FINEABLE']);
    const noReason = await decideV(w, l, { decision: 'DISMISS' });
    expect([noReason.status, noReason.body.errors?.[0]?.field]).toEqual([422, 'decisionNote']);
    const d = await decideV(w, l, { decision: 'DISMISS', decisionNote: 'Not enough proof' });
    expect(d.body.data).toMatchObject({
      status: 'DISMISSED',
      decision: 'DISMISS',
      decisionNote: 'Not enough proof',
    });
  });

  it('rules.requireNoticeBeforeFine false: a fine straight from REPORTED', async () => {
    await fineRule(w);
    await setRuleSetting(w.sid, 'rules.requireNoticeBeforeFine', false);
    const v = await report(w, 'QUIET');
    const r = await decideV(w, v.id, { decision: 'FINE' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.status).toBe('FINED');
  });
});

describe('fine amount and invoice (BR-23-55, 56, T23-38, T23-39)', () => {
  it('T23-38 escalation 100 / 150 / 200 % for offences 1, 2, 3, capped at the maximum; repeat offender alert at offence 3', async () => {
    const rule = await fineRule(w, {
      escalation: [
        { offenceNo: 2, multiplierPercent: 150 },
        { offenceNo: 3, multiplierPercent: 200 },
      ],
      maxFinePaise: 90_000,
    });
    const first = await fined();
    expect(await row(first)).toMatchObject({
      offenceNo: 1,
      finePaise: 50_000,
      multiplierPercent: 100,
      baseFinePaise: 50_000,
    });
    const id2 = await ready();
    const view = await w.c('get', `/rule-violations/${id2}`);
    expect(view.body.data.suggestedFinePaise).toBe(75_000);
    expect(view.body.data.suggestedOffenceNo).toBe(2);
    const second = await decideV(w, id2, { decision: 'FINE' });
    expect(second.body.data).toMatchObject({
      offenceNo: 2,
      finePaise: 75_000,
      multiplierPercent: 150,
      isRepeatOffender: false,
    });
    const id3 = await ready();
    const third = await decideV(w, id3, { decision: 'FINE' });
    expect(third.body.data).toMatchObject({
      offenceNo: 3,
      finePaise: 90_000, // 100,000 capped at the maximum
      multiplierPercent: 200,
      baseFinePaise: 50_000,
      isRepeatOffender: true,
    });
    await settle();
    const alert = await inboxOf(w.secretary.userId, 'rules.repeat_offender_alert');
    expect(alert).toHaveLength(1);
    expect(await inboxOf(w.adminId, 'rules.repeat_offender_alert')).toHaveLength(1);
    // a decision outside the repeat window does not count
    await makeViolation(rule, w.owners[1]!.unitId, { status: 'FINED' });
    await RuleViolation.update({ decidedOn: '2025-12-01' } as never, {
      where: { unitId: w.owners[1]!.unitId },
    });
    const other = await ready(w.owners[1]!.unitId);
    expect((await decideV(w, other, { decision: 'FINE' })).body.data.offenceNo).toBe(1);
  });

  it('fine amount: other than suggested needs a note (≥ 10); outside 100 … max → 422 FINE_AMOUNT_INVALID; invoice FINE, due + 15, appeal + 15', async () => {
    await fineRule(w);
    const id = await ready();
    const noNote = await decideV(w, id, { decision: 'FINE', finePaise: 60_000 });
    expect([noNote.status, noNote.body.errors?.[0]?.field]).toEqual([422, 'decisionNote']);
    const over = await decideV(w, id, {
      decision: 'FINE',
      finePaise: 200_100,
      decisionNote: 'Repeated many times',
    });
    expect([over.status, over.body.code]).toEqual([422, 'FINE_AMOUNT_INVALID']);
    const under = await decideV(w, id, {
      decision: 'FINE',
      finePaise: 99,
      decisionNote: 'Token fine for this',
    });
    expect([under.status, under.body.code]).toEqual([422, 'FINE_AMOUNT_INVALID']);
    const r = await decideV(w, id, {
      decision: 'FINE',
      finePaise: 60_000,
      decisionNote: 'Party went on till 2 am',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({
      status: 'FINED',
      finePaise: 60_000,
      offenceNo: 1,
      fineDueOn: '2026-12-22',
      appealUntil: '2026-12-22',
      decidedBy: { id: w.adminId },
    });
    const inv = (await Invoice.findByPk(r.body.data.invoiceId))!;
    expect(inv).toMatchObject({
      refType: 'rule_violation',
      refId: id,
      totalPaise: 60_000,
      invoiceType: 'ADHOC',
    });
    expect(r.body.data.invoiceNo).toBe(inv.invoiceNo);
    const mail = await inboxOf(o1().userId, 'rules.fine_levied');
    expect(mail[0]!.body).toContain('₹600');
    expect(mail[0]!.body).toContain(inv.invoiceNo);
    expect(await AuditLog.count({ where: { action: 'documents.violation.fined' } })).toBe(1);
  });

  it('T23-39 a flat with no bill-to party: 422 NO_BILL_TO and nothing is saved', async () => {
    await fineRule(w);
    const id = await ready(w.emptyUnitId);
    const before = await row(id);
    const r = await decideV(w, id, { decision: 'FINE' });
    expect([r.status, r.body.code]).toEqual([422, 'NO_BILL_TO']);
    const after = await row(id);
    expect(after).toMatchObject({
      status: 'NOTICE_SENT',
      version: before.version,
      invoiceId: null,
      finePaise: 0,
    });
    expect(await Invoice.count({ where: { refType: 'rule_violation', refId: id } })).toBe(0);
    expect(await AuditLog.count({ where: { action: 'documents.violation.fined' } })).toBe(0);
  });
});

describe('appeals (BR-23-57, T23-40)', () => {
  it('the flat appeals once within the window; the original decider cannot decide it; REJECT returns to FINED', async () => {
    await fineRule(w);
    const id = await fined();
    const detail = await o1().c('get', `/me/violations/${id}`);
    expect(detail.body.data).toMatchObject({ canAppeal: true, canRespond: false });
    const a = await o1().c('post', `/me/violations/${id}/appeal`, {
      text: 'The fine is too high for a first time',
    });
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(a.body.data).toMatchObject({ status: 'APPEAL_PENDING', canAppeal: false });
    const twice = await w.secretary.c('post', `/rule-violations/${id}/appeal`, {
      text: 'Appeal once more please',
    });
    expect([twice.status, twice.body.code]).toEqual([409, 'APPEAL_ALREADY_FILED']);
    await settle();
    expect(await inboxOf(w.secretary.userId, 'rules.appeal_received')).toHaveLength(1);
    const own = await w.c('post', `/rule-violations/${id}/appeal-decision`, {
      version: await version(id),
      outcome: 'REJECT',
    });
    expect([own.status, own.body.code]).toEqual([409, 'MAKER_CHECKER_VIOLATION']);
    const rej = await w.secretary.c('post', `/rule-violations/${id}/appeal-decision`, {
      version: await version(id),
      outcome: 'REJECT',
      note: 'The fine stands',
    });
    expect(rej.status, JSON.stringify(rej.body)).toBe(200);
    expect(rej.body.data).toMatchObject({ status: 'FINED', appealOutcome: 'REJECTED' });
    expect((await inboxOf(o1().userId, 'rules.appeal_decided'))[0]!.body).toContain('REJECTED');
    const after = await w.secretary.c('post', `/rule-violations/${id}/appeal`, {
      text: 'One more appeal please',
    });
    expect([after.status, after.body.code]).toEqual([409, 'APPEAL_ALREADY_FILED']);
  });

  it('after the window: 422 APPEAL_WINDOW_CLOSED; ALLOW raises a FINE_WAIVER; approved → WAIVED, credit note, appeal ALLOWED', async () => {
    await fineRule(w);
    const late = await fined();
    await RuleViolation.update({ appealUntil: '2026-12-06' } as never, { where: { id: late } });
    const closed = await o1().c('post', `/me/violations/${late}/appeal`, { text: 'Too late to appeal this' });
    expect([closed.status, closed.body.code]).toEqual([422, 'APPEAL_WINDOW_CLOSED']);
    const id = await ready(w.owners[1]!.unitId);
    await decideV(w, id, { decision: 'FINE' });
    await w.secretary.c('post', `/rule-violations/${id}/appeal`, { text: 'Owner was travelling that week' });
    const allow = await w.secretary.c('post', `/rule-violations/${id}/appeal-decision`, {
      version: await version(id),
      outcome: 'ALLOW',
      note: 'Owner was away, proof seen',
    });
    expect(allow.status, JSON.stringify(allow.body)).toBe(200);
    expect(allow.body.data).toMatchObject({ status: 'APPEAL_PENDING', approval: { status: 'PENDING' } });
    const again = await w.secretary.c('post', `/rule-violations/${id}/appeal-decision`, {
      version: await version(id),
      outcome: 'REJECT',
    });
    expect([again.status, again.body.code]).toEqual([409, 'WAIVER_PENDING']);
    const req = (await requestOf('FINE_WAIVER', id))!;
    expect(req.payload).toMatchObject({ violationId: id, waivePercent: 100 });
    const d = await decideOver(w.c as never, Number(req.id), 'approve');
    expect(d.status, JSON.stringify(d.body)).toBe(200);
    await settle();
    const v = await row(id);
    expect(v).toMatchObject({ status: 'WAIVED', appealOutcome: 'ALLOWED', waivedPaise: 50_000 });
    expect(Number(v.waivedPercent)).toBe(100);
    expect(await BillingNote.count({ where: { invoiceId: v.invoiceId!, noteType: 'CREDIT' } as never })).toBe(
      1,
    );
    expect(await inboxOf(w.owners[1]!.userId, 'rules.fine_waived')).toHaveLength(1);
  });

  it('an allowed appeal whose waiver is rejected returns to FINED with appealOutcome REJECTED', async () => {
    await fineRule(w);
    const id = await fined();
    await o1().c('post', `/me/violations/${id}/appeal`, { text: 'Please reconsider this fine' });
    await w.secretary.c('post', `/rule-violations/${id}/appeal-decision`, {
      version: await version(id),
      outcome: 'ALLOW',
      waivePercent: 50,
    });
    const req = (await requestOf('FINE_WAIVER', id))!;
    const d = await decideOver(w.c as never, Number(req.id), 'reject', 'No grounds for a waiver');
    expect(d.status, JSON.stringify(d.body)).toBe(200);
    expect(await row(id)).toMatchObject({ status: 'FINED', appealOutcome: 'REJECTED', waivedPaise: 0 });
  });
});

describe('waivers (BR-23-58, T23-41)', () => {
  it('T23-41 waive 60 % (approved: credit 30,000), then 50 % → 422 WAIVER_EXCEEDS_FINE; 40 % pending blocks another (409 WAIVER_PENDING); approved → WAIVED', async () => {
    await fineRule(w);
    const id = await fined();
    const reason = 'Committee goodwill gesture';
    const notFined = await w.secretary.c(
      'post',
      `/rule-violations/${await ready(w.owners[1]!.unitId)}/waive`,
      {
        waivePercent: 10,
        reason,
      },
    );
    expect([notFined.status, notFined.body.code]).toEqual([409, 'INVALID_STATE']);
    const w60 = await w.secretary.c('post', `/rule-violations/${id}/waive`, { waivePercent: 60, reason });
    expect(w60.status, JSON.stringify(w60.body)).toBe(200);
    expect(w60.body.data.approval).toMatchObject({ status: 'PENDING' });
    const pending = await w.secretary.c('post', `/rule-violations/${id}/waive`, { waivePercent: 10, reason });
    expect([pending.status, pending.body.code]).toEqual([409, 'WAIVER_PENDING']);
    await decideOver(w.c as never, Number((await requestOf('FINE_WAIVER', id))!.id), 'approve');
    const v = await row(id);
    expect(v).toMatchObject({ status: 'FINED', waivedPaise: 30_000 });
    expect(Number(v.waivedPercent)).toBe(60);
    expect(await BillingNote.count({ where: { invoiceId: v.invoiceId!, noteType: 'CREDIT' } as never })).toBe(
      1,
    );
    const w50 = await w.secretary.c('post', `/rule-violations/${id}/waive`, { waivePercent: 50, reason });
    expect([w50.status, w50.body.code]).toEqual([422, 'WAIVER_EXCEEDS_FINE']);
    const threeDp = await w.secretary.c('post', `/rule-violations/${id}/waive`, {
      waivePercent: 10.005,
      reason,
    });
    expect(threeDp.status).toBe(400);
    await w.secretary.c('post', `/rule-violations/${id}/waive`, { waivePercent: 40, reason });
    await decideOver(w.c as never, Number((await requestOf('FINE_WAIVER', id))!.id), 'approve');
    const done = await row(id);
    expect(done).toMatchObject({ status: 'WAIVED', waivedPaise: 50_000 });
    expect(await AuditLog.count({ where: { action: 'documents.violation.waived' } })).toBe(2);
    const view = await w.c('get', `/rule-violations/${id}`);
    expect(view.body.data).toMatchObject({ waivedPercent: '100.00', waivedPaise: 50_000 });
  });

  it('a fine waived 100 % after it was paid: credited to the advance, WAIVED', async () => {
    await fineRule(w);
    const id = await fined();
    const v = await row(id);
    setBillingPorts({
      payments: {
        onInvoiceCancelled: async (_ctx, invoiceId, t) => {
          const inv = await Invoice.findByPk(invoiceId, { transaction: t });
          const paid = Number(inv?.paidPaise ?? 0);
          if (paid > 0) await invoices.reverseAllocation(sysCtx(w.sid) as never, invoiceId, paid, t);
        },
      },
    });
    await payInvoice(w.sid, Number(v.invoiceId));
    expect((await Invoice.findByPk(v.invoiceId!))!.status).toBe('PAID');
    await w.secretary.c('post', `/rule-violations/${id}/waive`, {
      waivePercent: 100,
      reason: 'Paid by mistake, refund it',
    });
    const d = await decideOver(w.c as never, Number((await requestOf('FINE_WAIVER', id))!.id), 'approve');
    expect(d.status, JSON.stringify(d.body)).toBe(200);
    expect(await row(id)).toMatchObject({ status: 'WAIVED', waivedPaise: 50_000 });
  });
});

describe('job rules:sync-fines (BR-23-59)', () => {
  it('closes paid fines without an open approval; alerts staff once about an overdue reply; a second run does nothing', async () => {
    await fineRule(w);
    const paid = await fined();
    const held = await ready(w.owners[1]!.unitId);
    await decideV(w, held, { decision: 'FINE' });
    await payInvoice(w.sid, Number((await row(paid)).invoiceId));
    await payInvoice(w.sid, Number((await row(held)).invoiceId));
    await w.secretary.c('post', `/rule-violations/${held}/waive`, {
      waivePercent: 10,
      reason: 'Waiting for approval',
    });
    const quiet = await report(w, 'QUIET', { unitId: w.owners[2]!.unitId });
    await notice(w, quiet.id);
    await noticeLapsed(quiet.id);
    expect(await runDocumentsJob(JOBS.syncFines, { societyId: w.sid })).toEqual([w.sid]);
    await settle();
    expect(await row(paid)).toMatchObject({ status: 'CLOSED' });
    expect((await row(paid)).closedAt).toBeTruthy();
    expect((await row(held)).status).toBe('FINED');
    expect(await inboxOf(w.secretary.userId, 'rules.response_overdue')).toHaveLength(1);
    await runDocumentsJob(JOBS.syncFines, { societyId: w.sid });
    await settle();
    expect(await inboxOf(w.secretary.userId, 'rules.response_overdue')).toHaveLength(1);
    expect(await AuditLog.count({ where: { action: 'documents.violation.closed' } })).toBe(1);
  });
});

describe('ruleViolations.create for modules 19 and 09 (BR-23-51, T23-43, README Q1)', () => {
  const call = (input: Record<string, unknown>) =>
    sequelize.transaction(t =>
      ruleViolations.create(
        w.admin,
        {
          unitId: o1().unitId,
          ruleKey: 'PARKING',
          description: 'Parked in a visitor slot',
          finePaise: 50_000,
          refType: 'parking_violation',
          refId: 77,
          ...input,
        } as never,
        t,
      ),
    );

  it('T23-43 the same ref twice returns the same row and one invoice; SYSTEM source, FINED, flat notified; 0 → WARNED', async () => {
    const a = await call({});
    const b = await call({});
    expect(b).toEqual(a);
    expect(a.invoiceId).toBeTruthy();
    expect(await Invoice.count({ where: { refType: 'rule_violation', refId: a.id } })).toBe(1);
    expect(await row(a.id)).toMatchObject({
      source: 'SYSTEM',
      status: 'FINED',
      decision: 'FINE',
      refType: 'parking_violation',
      refId: 77,
      offenceNo: 1,
      decidedBy: w.adminId,
      finePaise: 50_000,
    });
    expect(await inboxOf(o1().userId, 'rules.fine_levied')).toHaveLength(1);
    const warn = await call({ refId: 78, finePaise: 0 });
    expect(warn.invoiceId).toBeNull();
    expect(await row(warn.id)).toMatchObject({ status: 'WARNED', decision: 'WARN', offenceNo: 2 });
    await expect(call({ refId: 79, finePaise: 50 })).rejects.toMatchObject({ code: 'FINE_AMOUNT_INVALID' });
    await expect(call({ refId: 80, refType: 'Parking' })).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
    await expect(call({ refId: 81, ruleKey: 'NO_SUCH' })).rejects.toMatchObject({ code: 'RULE_NOT_FOUND' });
  });

  it('Q1: module 09 RENOVATION fines answer 404 RULE_NOT_FOUND while RENOVATION is the seeded draft; after it is published they invoice', async () => {
    await w.c('get', '/rules'); // seeds 7.15 (a failed call rolls its own seeding back with the caller's transaction)
    const reno = {
      ruleKey: 'RENOVATION',
      refType: 'renovation_permit',
      refId: 5,
      description: 'Renovation violation (NOISE): drilling at night',
    };
    await expect(call(reno)).rejects.toMatchObject({ code: 'RULE_NOT_FOUND' });
    // coordinator decision: through the module 09 adapter the unpublished rule is skipped, the caller's transaction commits
    const saved = part3Ports();
    wireDocumentsPorts();
    try {
      const before = await RuleViolation.count({ where: { societyId: w.sid } });
      const committed = await sequelize.transaction(async t => {
        await part3Ports().ruleViolations.create(
          w.admin,
          { unitId: o1().unitId, finePaise: 50_000, ...reno } as never,
          t,
        );
        return 'committed';
      });
      expect(committed).toBe('committed');
      expect(await RuleViolation.count({ where: { societyId: w.sid } })).toBe(before);
    } finally {
      setResidentPart3Ports(saved);
    }
    const draft = (await SocietyRule.findOne({ where: { societyId: w.sid, ruleKey: 'RENOVATION' } }))!;
    expect(draft.status).toBe('DRAFT');
    await w.c('patch', `/rules/${draft.id}`, {
      version: 1,
      isFineable: true,
      defaultFinePaise: 100_000,
      maxFinePaise: 500_000,
    });
    const p = await w.secretary.c('post', `/rules/${draft.id}/publish`, { version: 2 });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    const out = await call(reno);
    expect(out.invoiceNo).toBeTruthy();
    expect(await row(out.id)).toMatchObject({ ruleKey: 'RENOVATION', status: 'FINED', finePaise: 50_000 });
  });
});
