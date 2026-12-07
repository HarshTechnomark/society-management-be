import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, RuleViolation, closeDb } from '../../../src/models';
import { idem } from '../../helpers/access';
import { events } from '../../helpers/auth';
import {
  docWorld,
  makeFile,
  makeRule,
  makeViolation,
  resetDocuments,
  type DocWorld,
} from '../../helpers/documents';
import { fineRule, inboxOf, notice, report, settle } from '../../helpers/documents-rules';

/** Part 23.4 violation workflow before the decision (BR-23-50, 52, 53, 60, 6.7), lists, evidence, resident routes, isolation (T23-01). */
afterAll(closeDb);

let w: DocWorld;
beforeEach(async () => {
  await resetDocuments();
  w = await docWorld();
});
const o1 = () => w.owners[0]!;

describe('record and edit (BR-23-50)', () => {
  it('records a REPORTED violation of a published rule with evidence; the reporter is stored; audit holds lengths only', async () => {
    await fineRule(w);
    const v = await report(w, 'QUIET', { evidence: 2, offenderResidentId: o1().residentId });
    expect(v).toMatchObject({
      unitId: o1().unitId,
      unitLabel: w.units[0]!.label,
      offenderResidentId: o1().residentId,
      offenderName: 'Owner One',
      rule: { ruleKey: 'QUIET', versionNo: 1, title: 'Quiet hours', isFineable: true, maxFinePaise: 200_000 },
      source: 'ADMIN',
      refType: null,
      status: 'REPORTED',
      occurredOn: '2026-12-06',
      location: 'Balcony',
      reportedBy: { id: w.secretary.userId, name: 'Secretary' },
      noticeIssuedAt: null,
      offenceNo: null,
      suggestedOffenceNo: 1,
      suggestedFinePaise: 50_000,
      decision: null,
      finePaise: null,
      waivedPaise: 0,
      waivedPercent: '0.00',
      approval: null,
      version: 1,
    });
    expect(v.evidence.map((e: any) => e.name)).toEqual(['evidence-1.jpg', 'evidence-2.jpg']);
    const row = (await RuleViolation.findByPk(v.id))!;
    expect(row.reportedByUserId).toBe(w.secretary.userId);
    const a = (await AuditLog.findOne({ where: { action: 'documents.violation.created' } }))!;
    expect(JSON.stringify(a.after)).not.toContain('Loud music');
    expect((a.after as any).descriptionLength).toBe('Loud music after 11 pm on Saturday night'.length);
    expect((a.after as any).evidenceCount).toBe(2);
  });

  it('refuses: a draft-only key (404 RULE_NOT_FOUND), a date outside 90 days, a person not of the flat, wrong evidence purpose, no create permission', async () => {
    await w.c('get', '/rules'); // seeds the 7.15 rules
    const base = {
      unitId: o1().unitId,
      occurredOn: '2026-12-06',
      description: 'Pet left in the lobby again',
    };
    const draft = await w.secretary.c(
      'post',
      '/rule-violations',
      { ...base, ruleKey: 'PETS' },
      { headers: idem() },
    );
    expect([draft.status, draft.body.code]).toEqual([404, 'RULE_NOT_FOUND']);
    await fineRule(w);
    const post = (b: object, c = w.secretary.c) =>
      c('post', '/rule-violations', { ...base, ruleKey: 'QUIET', ...b }, { headers: idem() });
    const future = await post({ occurredOn: '2026-12-08' });
    expect([future.status, future.body.code, future.body.errors?.[0]?.field]).toEqual([
      422,
      'VALIDATION_FAILED',
      'occurredOn',
    ]);
    expect((await post({ occurredOn: '2026-09-07' })).status).toBe(422); // 91 days ago
    expect((await post({ occurredOn: '2026-09-08' })).status).toBe(201); // 90 days ago
    const stranger = await post({ offenderResidentId: w.owners[1]!.residentId });
    expect([stranger.status, stranger.body.errors?.[0]?.field]).toEqual([422, 'offenderResidentId']);
    const doc = makeFile(w.sid, { purpose: 'DOCUMENT' });
    const wrong = await post({ evidenceFileIds: [doc] });
    expect([wrong.status, wrong.body.code]).toEqual([422, 'FILE_NOT_LINKABLE']);
    const six = await post({
      evidenceFileIds: [1, 2, 3, 4, 5, 6].map(() => makeFile(w.sid, { purpose: 'RULE_EVIDENCE' })),
    });
    expect(six.status).toBe(400);
    const treasurer = await post({}, w.treasurer.c);
    expect([treasurer.status, treasurer.body.code]).toEqual([403, 'PERMISSION_DENIED']);
    const archived = await post({ unitId: 999_999 });
    expect(archived.status).toBe(404);
  });

  it('PATCH while REPORTED only (version checked, evidence replaced); after the notice 409 INVALID_STATE', async () => {
    await fineRule(w);
    const v = await report(w, 'QUIET', { evidence: 1 });
    const keep = makeFile(w.sid, { purpose: 'RULE_EVIDENCE', name: 'new.png', contentType: 'image/png' });
    const stale = await w.secretary.c('patch', `/rule-violations/${v.id}`, { version: 5, location: 'Lift' });
    expect([stale.status, stale.body.code]).toEqual([409, 'STALE_VERSION']);
    const p = await w.secretary.c('patch', `/rule-violations/${v.id}`, {
      version: 1,
      location: 'Lift lobby',
      description: 'Loud music and shouting after midnight',
      evidenceFileIds: [keep],
    });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.data).toMatchObject({ location: 'Lift lobby', version: 2 });
    expect(p.body.data.evidence.map((e: any) => e.name)).toEqual(['new.png']);
    await notice(w, v.id);
    const late = await w.secretary.c('patch', `/rule-violations/${v.id}`, { version: 3, location: 'Gate' });
    expect([late.status, late.body.code]).toEqual([409, 'INVALID_STATE']);
  });
});

describe('notice, response and hearing (BR-23-52, 53)', () => {
  it('notice: default reply date today + 7; range 1–60 days; flat notified and unit event (ids and status only); second notice 409', async () => {
    await fineRule(w);
    const v = await report(w, 'QUIET');
    const bad = await w.secretary.c('post', `/rule-violations/${v.id}/notice`, {
      message: 'Please explain the noise.',
      responseDueOn: '2026-12-07',
    });
    expect([bad.status, bad.body.errors?.[0]?.field]).toEqual([422, 'responseDueOn']);
    const far = await w.secretary.c('post', `/rule-violations/${v.id}/notice`, {
      message: 'Please explain the noise.',
      responseDueOn: '2027-02-06',
    });
    expect(far.status).toBe(422);
    const n = await notice(w, v.id);
    expect(n).toMatchObject({ status: 'NOTICE_SENT', responseDueOn: '2026-12-14' });
    expect(n.noticeMessage).toBe('Please explain the noise complaint received about your flat.');
    const again = await w.secretary.c('post', `/rule-violations/${v.id}/notice`, {
      message: 'Please explain the noise.',
    });
    expect([again.status, again.body.code]).toEqual([409, 'INVALID_STATE']);
    const inbox = await inboxOf(o1().userId, 'rules.show_cause_notice');
    expect(inbox).toHaveLength(1);
    expect(inbox[0]!.deepLink).toBe(`/me/violations/${v.id}`);
    expect(inbox[0]!.body).toContain('14 Dec 2026');
    const rt = events.filter(
      e => e.room === `unit:${o1().unitId}` && e.event === 'documents.violation.changed',
    );
    expect(rt.map(e => e.payload)).toEqual([{ violationId: v.id, status: 'NOTICE_SENT' }]);
  });

  it('response once (staff or the flat); staff with rules.edit notified; hearing future ≤ 60 days, reschedule allowed', async () => {
    await fineRule(w);
    const v = await report(w, 'QUIET');
    const early = await w.secretary.c('post', `/rule-violations/${v.id}/response`, {
      text: 'We were not home',
    });
    expect([early.status, early.body.code]).toEqual([409, 'INVALID_STATE']);
    await notice(w, v.id);
    const past = await w.secretary.c('post', `/rule-violations/${v.id}/hearing`, {
      hearingAt: '2026-12-07T04:00:00Z',
    });
    expect([past.status, past.body.code]).toEqual([422, 'HEARING_DATE_INVALID']);
    const far = await w.secretary.c('post', `/rule-violations/${v.id}/hearing`, {
      hearingAt: '2027-02-06T05:00:00Z',
    });
    expect([far.status, far.body.code]).toEqual([422, 'HEARING_DATE_INVALID']);
    const h = await w.secretary.c('post', `/rule-violations/${v.id}/hearing`, {
      hearingAt: '2026-12-12T13:30:00Z',
      hearingVenue: 'Society office',
    });
    expect(h.status, JSON.stringify(h.body)).toBe(200);
    expect(h.body.data).toMatchObject({ status: 'HEARING_SCHEDULED', hearingVenue: 'Society office' });
    const h2 = await w.secretary.c('post', `/rule-violations/${v.id}/hearing`, {
      hearingAt: '2026-12-13T13:30:00Z',
    });
    expect(h2.body.data.hearingAt).toBe('2026-12-13T13:30:00.000Z');
    const hearingMail = await inboxOf(o1().userId, 'rules.hearing_scheduled', 2);
    expect(hearingMail[0]!.body).toContain('12 Dec 2026, 19:00');
    const r = await o1().c('post', `/me/violations/${v.id}/response`, {
      text: 'The music was from the next flat',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({ canRespond: false });
    expect(r.body.data.respondedAt).toBeTruthy();
    const twice = await w.secretary.c('post', `/rule-violations/${v.id}/response`, { text: 'Second answer' });
    expect([twice.status, twice.body.code]).toEqual([409, 'INVALID_STATE']);
    await settle();
    expect(await inboxOf(w.secretary.userId, 'rules.response_received')).toHaveLength(1);
    expect(await inboxOf(w.treasurer.userId, 'rules.response_received', 0)).toHaveLength(0);
    const a = (await AuditLog.findOne({ where: { action: 'documents.violation.responded' } }))!;
    expect(JSON.stringify(a.after)).not.toContain('next flat');
  });
});

describe('lists, evidence and resident routes (BR-23-60)', () => {
  it("admin list filters and sorts; resident list shows only the flat's rows; evidence downloads only after the notice", async () => {
    const rule = await fineRule(w);
    const a = await report(w, 'QUIET', { evidence: 1 });
    await report(w, 'QUIET', { unitId: w.owners[1]!.unitId });
    await makeViolation(rule, o1().unitId, { status: 'WARNED' });
    const all = await w.c('get', '/rule-violations');
    expect(all.status).toBe(200);
    expect(all.body.pagination.total).toBe(3);
    expect(all.body.data[0]).not.toHaveProperty('noticeMessage');
    expect(all.body.data[0]).not.toHaveProperty('evidence');
    const mine = await w.c('get', '/rule-violations', undefined, {
      query: { unitId: String(o1().unitId), status: 'REPORTED' },
    });
    expect(mine.body.data.map((x: any) => x.id)).toEqual([a.id]);
    const byDate = await w.c('get', '/rule-violations', undefined, {
      query: { from: '2026-12-07', to: '2026-12-07' },
    });
    expect(byDate.body.pagination.total).toBe(2); // reported today (the WARNED factory row is from 5 Dec)
    const flat = await o1().c('get', '/me/violations');
    expect(flat.status, JSON.stringify(flat.body)).toBe(200);
    expect(flat.body.data.map((x: any) => x.unitId)).toEqual([o1().unitId, o1().unitId]);
    expect(flat.body.data[0]).not.toHaveProperty('reportedBy');
    const fileId = a.evidence[0].fileId;
    const admin = await w.c('get', `/rule-violations/${a.id}/evidence/${fileId}/download-url`);
    expect(admin.status, JSON.stringify(admin.body)).toBe(200);
    expect(admin.body.data.fileName).toBe('evidence-1.jpg');
    expect(admin.headers?.['cache-control'] ?? 'no-store').toContain('no-store');
    const before = await o1().c('get', `/me/violations/${a.id}/evidence/${fileId}/download-url`);
    expect([before.status, before.body.code]).toEqual([404, 'NOT_FOUND']);
    const detailBefore = await o1().c('get', `/me/violations/${a.id}`);
    expect(detailBefore.body.data.evidence).toEqual([]);
    await notice(w, a.id);
    const after = await o1().c('get', `/me/violations/${a.id}/evidence/${fileId}/download-url`);
    expect(after.status).toBe(200);
    const detail = await o1().c('get', `/me/violations/${a.id}`);
    expect(detail.body.data).toMatchObject({ status: 'NOTICE_SENT', canRespond: true, canAppeal: false });
    expect(detail.body.data.evidence).toHaveLength(1);
    const other = await w.owners[1]!.c('get', `/me/violations/${a.id}`);
    expect([other.status, other.body.code]).toEqual([404, 'NOT_FOUND']);
    const otherFile = await w.c(
      'get',
      `/rule-violations/${a.id}/evidence/${makeFile(w.sid, { purpose: 'RULE_EVIDENCE' })}/download-url`,
    );
    expect(otherFile.status).toBe(404);
  });
});

describe('tenant isolation (T23-01, BR-23-76)', () => {
  it("another society's violation is 404 NOT_FOUND on every admin and resident route and nothing changes", async () => {
    const other = await docWorld('PREMIUM');
    const rule = await makeRule(other.sid, { ruleKey: 'FOREIGN' });
    const v = await makeViolation(rule, other.owners[0]!.unitId, { status: 'NOTICE_SENT' });
    const fined = await makeViolation(rule, other.owners[0]!.unitId, { status: 'FINED' });
    const file = makeFile(other.sid, { purpose: 'RULE_EVIDENCE' });
    const admin: [string, string, unknown][] = [
      ['get', `/rule-violations/${v.id}`, undefined],
      ['patch', `/rule-violations/${v.id}`, { version: 1, location: 'Gate' }],
      ['post', `/rule-violations/${v.id}/notice`, { message: 'Please explain this to us.' }],
      ['post', `/rule-violations/${v.id}/response`, { text: 'Answer from a stranger' }],
      ['post', `/rule-violations/${v.id}/hearing`, { hearingAt: '2026-12-12T13:30:00Z' }],
      ['post', `/rule-violations/${v.id}/decision`, { version: 1, decision: 'WARN' }],
      ['post', `/rule-violations/${fined.id}/appeal`, { text: 'Appeal from a stranger' }],
      ['post', `/rule-violations/${fined.id}/appeal-decision`, { version: 1, outcome: 'REJECT' }],
      ['post', `/rule-violations/${fined.id}/waive`, { waivePercent: 50, reason: 'Waive for a stranger' }],
      ['get', `/rule-violations/${v.id}/evidence/${file}/download-url`, undefined],
    ];
    for (const [m, p, b] of admin) {
      const res = await w.c(m as never, p, b, { headers: idem() });
      expect([m, p, res.status, res.body.code]).toEqual([m, p, 404, 'NOT_FOUND']);
    }
    const resident: [string, string, unknown][] = [
      ['get', `/me/violations/${v.id}`, undefined],
      ['post', `/me/violations/${v.id}/response`, { text: 'Answer from a stranger' }],
      ['post', `/me/violations/${fined.id}/appeal`, { text: 'Appeal from a stranger' }],
      ['get', `/me/violations/${v.id}/evidence/${file}/download-url`, undefined],
    ];
    for (const [m, p, b] of resident) {
      const res = await o1().c(m as never, p, b);
      expect([m, p, res.status, res.body.code]).toEqual([m, p, 404, 'NOT_FOUND']);
    }
    const create = await w.secretary.c(
      'post',
      '/rule-violations',
      {
        unitId: other.owners[0]!.unitId,
        ruleKey: 'FOREIGN',
        occurredOn: '2026-12-06',
        description: 'Foreign unit and rule',
      },
      { headers: idem() },
    );
    expect(create.status).toBe(404);
    expect((await RuleViolation.findByPk(v.id))!.version).toBe(1);
    expect((await RuleViolation.findByPk(fined.id))!.status).toBe('FINED');
    const list = await w.c('get', '/rule-violations');
    expect(list.body.pagination.total).toBe(0);
  });
});
