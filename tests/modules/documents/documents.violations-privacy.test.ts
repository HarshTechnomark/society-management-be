import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { InboxItem, RuleViolation, closeDb } from '../../../src/models';
import { decideOver, ensureSystemUser, requestOf } from '../../helpers/approvals-decide';
import { events } from '../../helpers/auth';
import { docWorld, resetDocuments, type DocWorld } from '../../helpers/documents';
import { decideV, fineRule, notice, report, settle, version } from '../../helpers/documents-rules';

/** Part 23.4 reporter privacy (BR-23-60, T23-42): the reporter never reaches the offender flat (bodies, notifications, realtime). */
afterAll(closeDb);

let w: DocWorld;
beforeEach(async () => {
  await resetDocuments();
  await ensureSystemUser();
  w = await docWorld();
});

const FORBIDDEN_KEYS = [
  'reportedBy',
  'reportedByUserId',
  'decidedBy',
  'refType',
  'refId',
  'suggestedOffenceNo',
  'suggestedFinePaise',
  'approval',
];
/** Every key of a JSON value (deep). */
function keysOf(v: unknown, out: string[] = []): string[] {
  if (Array.isArray(v)) v.forEach(x => keysOf(x, out));
  else if (v && typeof v === 'object')
    for (const [k, x] of Object.entries(v)) {
      out.push(k);
      keysOf(x, out);
    }
  return out;
}
function assertNoReporter(label: string, body: unknown, reporter: { id: number; name: string }): void {
  const keys = keysOf(body);
  for (const k of FORBIDDEN_KEYS) expect(keys, `${label}: key ${k}`).not.toContain(k);
  const text = JSON.stringify(body);
  expect(text, `${label}: reporter name`).not.toContain(reporter.name);
  expect(text, `${label}: reporter id`).not.toMatch(new RegExp(`(?<![0-9])${reporter.id}(?![0-9])`));
}

describe('T23-42 reporter privacy', () => {
  it('no /me body, inbox item or unit realtime payload carries the reporter through notice, hearing, response, fine, appeal and waiver', async () => {
    await fineRule(w);
    const reporter = { id: w.secretary.userId, name: 'Secretary' };
    const owner = w.owners[0]!;
    const v = await report(w, 'QUIET', { evidence: 1, offenderResidentId: owner.residentId });
    const bodies: [string, unknown][] = [];
    const me = async (label: string, m: 'get' | 'post', p: string, b?: unknown) => {
      const r = await owner.c(m, p, b);
      expect(r.status, `${label} ${JSON.stringify(r.body)}`).toBe(200);
      bodies.push([label, r.body]);
      return r.body.data;
    };
    await me('list (reported)', 'get', '/me/violations');
    await me('detail (reported)', 'get', `/me/violations/${v.id}`);
    await notice(w, v.id);
    await w.secretary.c('post', `/rule-violations/${v.id}/hearing`, { hearingAt: '2026-12-10T13:30:00Z' });
    const detail = await me('detail (notice)', 'get', `/me/violations/${v.id}`);
    await me('evidence', 'get', `/me/violations/${v.id}/evidence/${detail.evidence[0].fileId}/download-url`);
    await me('respond', 'post', `/me/violations/${v.id}/response`, {
      text: 'It was a one-time birthday party',
    });
    await RuleViolation.update({ hearingAt: new Date('2026-12-07T03:00:00Z') } as never, {
      where: { id: v.id },
    });
    const fine = await decideV(w, v.id, { decision: 'FINE' });
    expect(fine.status, JSON.stringify(fine.body)).toBe(200);
    await me('appeal', 'post', `/me/violations/${v.id}/appeal`, { text: 'Please reduce the fine this time' });
    const allow = await w.treasurer.c('get', `/rule-violations/${v.id}`); // staff with view see the reporter
    expect(allow.body.data.reportedBy).toEqual({ id: reporter.id, name: reporter.name });
    await w.secretary.c('post', `/rule-violations/${v.id}/appeal-decision`, {
      version: await version(v.id),
      outcome: 'ALLOW',
      waivePercent: 50,
      note: 'First offence, halve the fine',
    });
    await decideOver(w.c as never, Number((await requestOf('FINE_WAIVER', v.id))!.id), 'approve');
    await settle();
    await me('list (final)', 'get', '/me/violations');
    await me('detail (final)', 'get', `/me/violations/${v.id}`);
    await me('rule book', 'get', '/me/rule-book');
    for (const [label, body] of bodies) assertNoReporter(label, body, reporter);

    const inbox = await InboxItem.findAll({ where: { userId: owner.userId } });
    const keys = inbox.map(i => i.templateKey).filter(k => k.startsWith('rules.'));
    expect(keys.sort()).toEqual(
      [
        'rules.appeal_decided',
        'rules.fine_levied',
        'rules.fine_waived',
        'rules.hearing_scheduled',
        'rules.show_cause_notice',
      ].sort(),
    );
    for (const i of inbox) {
      expect(`${i.title} ${i.body}`, i.templateKey).not.toContain(reporter.name);
      expect(i.deepLink ?? '', i.templateKey).not.toContain(String(reporter.id));
    }
    const unitEvents = events.filter(e => e.room === `unit:${owner.unitId}`);
    const ours = unitEvents.filter(e => e.event === 'documents.violation.changed');
    expect(ours.length).toBeGreaterThanOrEqual(5);
    for (const e of ours) expect(Object.keys(e.payload as object).sort()).toEqual(['status', 'violationId']);
    for (const e of unitEvents) assertNoReporter(`realtime ${e.event}`, e.payload, reporter);
  });
});
