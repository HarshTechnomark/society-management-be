import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, Notice, RuleViolation, SocietyRule, closeDb } from '../../../src/models';
import { ensureSeeded } from '../../../src/modules/documents/documents.seed';
import { seedRulebookFor } from '../../../src/modules/documents/documents.rulebook.seed';
import { idem } from '../../helpers/access';
import {
  docWorld,
  makeDocument,
  makeFolder,
  makeRule,
  resetDocuments,
  type DocWorld,
} from '../../helpers/documents';
import { settle } from '../../helpers/documents-rules';

/** Part 23.4 rule book (BR-23-46..49, 6.6, T23-36): versions, publish with maker-checker, retire, acknowledgement, resident rule book. */
afterAll(closeDb);

let w: DocWorld;
beforeEach(async () => {
  await resetDocuments();
  w = await docWorld();
});

const body = 'No loud music, drilling or parties between 10 pm and 7 am on any day.';
const create = (c: DocWorld['c'], o: Record<string, unknown> = {}) =>
  c(
    'post',
    '/rules',
    {
      ruleKey: 'QUIET_HOURS',
      title: 'Quiet hours',
      category: 'NOISE',
      body,
      isFineable: true,
      defaultFinePaise: 50_000,
      maxFinePaise: 200_000,
      escalation: [
        { offenceNo: 2, multiplierPercent: 150 },
        { offenceNo: 3, multiplierPercent: 200 },
      ],
      ...o,
    },
    { headers: idem() },
  );

describe('seeded rules and the list (7.15, BR-23-74)', () => {
  it('the first read seeds PARKING (system, published) and five drafts once; one row per key with published / draft', async () => {
    const r = await w.c('get', '/rules', undefined, { query: { limit: '50' } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.map((x: any) => x.ruleKey).sort()).toEqual(
      ['COMMON_AREAS', 'NOISE', 'PARKING', 'PETS', 'RENOVATION', 'WASTE'].sort(),
    );
    const parking = r.body.data.find((x: any) => x.ruleKey === 'PARKING');
    expect(parking).toMatchObject({
      isSystem: true,
      latestStatus: 'PUBLISHED',
      published: { versionNo: 1, effectiveFrom: '2026-12-07' },
      draft: null,
      openViolations: 0,
    });
    const renovation = r.body.data.find((x: any) => x.ruleKey === 'RENOVATION');
    expect(renovation).toMatchObject({ latestStatus: 'DRAFT', published: null, draft: { versionNo: 1 } });
    // idempotent: a second read does not seed again
    await w.c('get', '/rules');
    expect(await SocietyRule.count({ where: { societyId: w.sid } })).toBe(6);
    const parkingRow = await SocietyRule.findOne({ where: { societyId: w.sid, ruleKey: 'PARKING' } });
    expect(parkingRow).toMatchObject({ defaultFinePaise: 50_000, maxFinePaise: 200_000 });
    expect(parkingRow!.escalation).toEqual([
      { offenceNo: 2, multiplierPercent: 150 },
      { offenceNo: 3, multiplierPercent: 200 },
    ]);
    // filters
    const drafts = await w.c('get', '/rules', undefined, { query: { status: 'DRAFT' } });
    expect(drafts.body.data).toHaveLength(5);
    const q = await w.c('get', '/rules', undefined, { query: { q: 'park' } });
    expect(q.body.data.map((x: any) => x.ruleKey)).toEqual(['PARKING']);
    const cat = await w.c('get', '/rules', undefined, { query: { category: 'PETS' } });
    expect(cat.body.data.map((x: any) => x.ruleKey)).toEqual(['PETS']);
    const paged = await w.c('get', '/rules', undefined, { query: { limit: '2', page: '2' } });
    expect(paged.body.pagination).toMatchObject({ page: 2, limit: 2, total: 6, totalPages: 3 });
  });

  it('permissions: treasurer views but cannot create (403); an owner cannot open /rules (403); unknown keys are 400', async () => {
    expect((await w.treasurer.c('get', '/rules')).status).toBe(200);
    const t = await create(w.treasurer.c);
    expect([t.status, t.body.code]).toEqual([403, 'PERMISSION_DENIED']);
    const o = await w.owners[0]!.c('get', '/rules');
    expect([o.status, o.body.code]).toEqual([403, 'PERMISSION_DENIED']);
    const bad = await create(w.c, { html: '<b>' });
    expect([bad.status, bad.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    const key = await create(w.c, { ruleKey: 'quiet' });
    expect(key.status).toBe(400);
  });
});

describe('create, edit, delete and new versions (BR-23-46)', () => {
  it('create a draft v1; same key → 409 RULE_KEY_EXISTS; fine rules: non-fineable with a fine and max < default are refused', async () => {
    const r = await create(w.secretary.c);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      ruleKey: 'QUIET_HOURS',
      versionNo: 1,
      status: 'DRAFT',
      isFineable: true,
      defaultFinePaise: 50_000,
      maxFinePaise: 200_000,
      firstOffenceWarning: false,
      requiresAck: false,
      isSystem: false,
      createdBy: { id: w.secretary.userId, name: 'Secretary' },
      version: 1,
      history: [{ versionNo: 1, status: 'DRAFT' }],
    });
    const again = await create(w.secretary.c);
    expect([again.status, again.body.code]).toEqual([409, 'RULE_KEY_EXISTS']);
    const nf = await create(w.c, { ruleKey: 'NO_FINE', isFineable: false, defaultFinePaise: 100 });
    expect(nf.status).toBe(400); // the schema refuses a fine on a non-fineable rule
    const max = await create(w.c, { ruleKey: 'BAD_MAX', defaultFinePaise: 50_000, maxFinePaise: 100 });
    expect(max.status).toBe(400);
    const esc = await create(w.c, {
      ruleKey: 'BAD_ESC',
      escalation: [
        { offenceNo: 3, multiplierPercent: 150 },
        { offenceNo: 2, multiplierPercent: 200 },
      ],
    });
    expect(esc.status).toBe(400);
    const audit = await AuditLog.findOne({
      where: { action: 'documents.rule.created', entityId: String(r.body.data.id) },
    });
    expect(audit).toBeTruthy();
    expect(JSON.stringify(audit!.after)).not.toContain(body);
  });

  it('patch: draft only, version checked; switching to not fineable clears the fines; a published rule is 409 INVALID_STATE', async () => {
    const r = await create(w.secretary.c);
    const id = r.body.data.id;
    const stale = await w.secretary.c('patch', `/rules/${id}`, { version: 9, title: 'Night quiet hours' });
    expect([stale.status, stale.body.code]).toEqual([409, 'STALE_VERSION']);
    const p = await w.secretary.c('patch', `/rules/${id}`, { version: 1, title: 'Night quiet hours' });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.data).toMatchObject({ title: 'Night quiet hours', version: 2 });
    const off = await w.secretary.c('patch', `/rules/${id}`, { version: 2, isFineable: false });
    expect(off.body.data).toMatchObject({ isFineable: false, defaultFinePaise: 0, maxFinePaise: 0 });
    const bad = await w.secretary.c('patch', `/rules/${id}`, { version: 3, defaultFinePaise: 1000 });
    expect([bad.status, bad.body.code]).toEqual([422, 'VALIDATION_FAILED']);
    const pub = await makeRule(w.sid, { ruleKey: 'LIFTS' });
    const pp = await w.c('patch', `/rules/${pub.id}`, { version: 1, title: 'Lift use' });
    expect([pp.status, pp.body.code]).toEqual([409, 'INVALID_STATE']);
  });

  it('new version copies the latest; a second draft is 409 RULE_DRAFT_EXISTS; delete removes a draft only', async () => {
    const pub = await makeRule(w.sid, { ruleKey: 'LIFTS' });
    const nv = await w.secretary.c('post', `/rules/${pub.id}/new-version`, {});
    expect(nv.status, JSON.stringify(nv.body)).toBe(201);
    expect(nv.body.data).toMatchObject({
      ruleKey: 'LIFTS',
      versionNo: 2,
      status: 'DRAFT',
      title: 'Quiet hours',
    });
    expect(nv.body.data.history.map((h: any) => [h.versionNo, h.status])).toEqual([
      [2, 'DRAFT'],
      [1, 'PUBLISHED'],
    ]);
    const again = await w.secretary.c('post', `/rules/${nv.body.data.id}/new-version`, {});
    expect([again.status, again.body.code]).toEqual([409, 'RULE_DRAFT_EXISTS']);
    const delPub = await w.c('delete', `/rules/${pub.id}`, { version: 1 });
    expect([delPub.status, delPub.body.code]).toEqual([409, 'INVALID_STATE']);
    const del = await w.c('delete', `/rules/${nv.body.data.id}`, { version: 1 });
    expect(del.status).toBe(204);
    expect(await SocietyRule.count({ where: { societyId: w.sid, ruleKey: 'LIFTS' } })).toBe(1);
    expect(await AuditLog.count({ where: { action: 'documents.rule.deleted' } })).toBe(1);
  });

  it('system rule: PARKING cannot be retired or deleted (409 RULE_SYSTEM_PROTECTED); its new draft may be deleted', async () => {
    await w.c('get', '/rules');
    const parking = (await SocietyRule.findOne({ where: { societyId: w.sid, ruleKey: 'PARKING' } }))!;
    const ret = await w.c('post', `/rules/${parking.id}/retire`, { reason: 'Not needed any more' });
    expect([ret.status, ret.body.code]).toEqual([409, 'RULE_SYSTEM_PROTECTED']);
    const del = await w.c('delete', `/rules/${parking.id}`, { version: parking.version });
    expect([del.status, del.body.code]).toEqual([409, 'RULE_SYSTEM_PROTECTED']);
    const nv = await w.secretary.c('post', `/rules/${parking.id}/new-version`, {});
    expect(nv.body.data).toMatchObject({ versionNo: 2, isSystem: true, status: 'DRAFT' });
    const d2 = await w.c('delete', `/rules/${nv.body.data.id}`, { version: 1 });
    expect(d2.status).toBe(204);
  });
});

describe('publish and retire (BR-23-47, 48)', () => {
  it('T23-36 the author cannot publish (409 MAKER_CHECKER_VIOLATION); another approver publishes and the old version is SUPERSEDED', async () => {
    const pub = await makeRule(w.sid, { ruleKey: 'LIFTS' });
    const nv = await w.c('post', `/rules/${pub.id}/new-version`, {});
    const id = nv.body.data.id;
    const own = await w.c('post', `/rules/${id}/publish`, { version: 1 });
    expect([own.status, own.body.code]).toEqual([409, 'MAKER_CHECKER_VIOLATION']);
    const committee = await w.committee.c('post', `/rules/${id}/publish`, { version: 1 });
    expect([committee.status, committee.body.code]).toEqual([403, 'PERMISSION_DENIED']);
    const late = await w.secretary.c('post', `/rules/${id}/publish`, {
      version: 1,
      effectiveFrom: '2027-03-08',
    });
    expect([late.status, late.body.code]).toEqual([422, 'VALIDATION_FAILED']);
    const past = await w.secretary.c('post', `/rules/${id}/publish`, {
      version: 1,
      effectiveFrom: '2026-12-06',
    });
    expect(past.status).toBe(422);
    const stale = await w.secretary.c('post', `/rules/${id}/publish`, { version: 7 });
    expect([stale.status, stale.body.code]).toEqual([409, 'STALE_VERSION']);
    const ok = await w.secretary.c('post', `/rules/${id}/publish`, {
      version: 1,
      effectiveFrom: '2026-12-15',
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data).toMatchObject({
      status: 'PUBLISHED',
      effectiveFrom: '2026-12-15',
      publishedBy: { id: w.secretary.userId, name: 'Secretary' },
      ackNoticeId: null,
    });
    expect(ok.body.data.history.map((h: any) => [h.versionNo, h.status])).toEqual([
      [2, 'PUBLISHED'],
      [1, 'SUPERSEDED'],
    ]);
    const again = await w.secretary.c('post', `/rules/${id}/publish`, { version: 2 });
    expect([again.status, again.body.code]).toEqual([409, 'INVALID_STATE']);
    expect(
      await AuditLog.count({ where: { action: 'documents.rule.published', entityId: String(id) } }),
    ).toBe(1);
    // a seeded draft (no author) may be published by any approver
    await w.c('get', '/rules');
    const noise = (await SocietyRule.findOne({ where: { societyId: w.sid, ruleKey: 'NOISE' } }))!;
    const n = await w.c('post', `/rules/${noise.id}/publish`, { version: 1 });
    expect(n.body.data).toMatchObject({ status: 'PUBLISHED', effectiveFrom: '2026-12-07' });
  });

  it('retire: PUBLISHED only; afterwards the key has no published version for new violations (404 RULE_NOT_FOUND)', async () => {
    const pub = await makeRule(w.sid, { ruleKey: 'LIFTS' });
    const short = await w.c('post', `/rules/${pub.id}/retire`, { reason: 'No' });
    expect(short.status).toBe(400);
    const r = await w.c('post', `/rules/${pub.id}/retire`, { reason: 'Replaced by the building policy' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({ status: 'RETIRED', retireReason: 'Replaced by the building policy' });
    expect(r.body.data.retiredAt).toBeTruthy();
    const again = await w.c('post', `/rules/${pub.id}/retire`, { reason: 'Replaced by the building policy' });
    expect([again.status, again.body.code]).toEqual([409, 'INVALID_STATE']);
    const v = await w.secretary.c(
      'post',
      '/rule-violations',
      {
        unitId: w.owners[0]!.unitId,
        ruleKey: 'LIFTS',
        occurredOn: '2026-12-06',
        description: 'Lift door held open for ten minutes',
      },
      { headers: idem() },
    );
    expect([v.status, v.body.code]).toEqual([404, 'RULE_NOT_FOUND']);
  });
});

describe('acknowledgement and the resident rule book (BR-23-49)', () => {
  it('requiresAck: publish creates one module 16 notice (ALL, GOVERNANCE); ack summary counts; the resident sees acknowledgedAt', async () => {
    const r = await create(w.secretary.c, { requiresAck: true });
    const id = r.body.data.id;
    const none = await w.c('get', `/rules/${id}/ack-summary`);
    expect(none.body.data).toEqual({ noticeId: null, audience: 0, acknowledged: 0, percent: '0.00' });
    const p = await w.c('post', `/rules/${id}/publish`, { version: 1 });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.data.ackNoticeId).toBeTruthy();
    const n = (await Notice.findByPk(p.body.data.ackNoticeId))!;
    expect(n).toMatchObject({
      kind: 'SYSTEM',
      category: 'GOVERNANCE',
      requiresAck: true,
      audienceType: 'ALL',
      sourceRefType: 'society_rule',
      sourceRefId: id,
    });
    await settle();
    const before = await w.owners[0]!.c('get', '/me/rule-book');
    expect(before.status, JSON.stringify(before.body)).toBe(200);
    const mine = before.body.data.rules.find((x: any) => x.id === id);
    expect(mine).toMatchObject({ requiresAck: true, noticeId: n.id, acknowledgedAt: null });
    const ack = await w.owners[0]!.c('post', `/me/notices/${n.id}/acknowledge`, {});
    expect(ack.status, JSON.stringify(ack.body)).toBe(200);
    const after = await w.owners[0]!.c('get', '/me/rule-book');
    expect(after.body.data.rules.find((x: any) => x.id === id).acknowledgedAt).toBeTruthy();
    const sum = await w.c('get', `/rules/${id}/ack-summary`);
    expect(sum.status).toBe(200);
    expect(sum.body.data.noticeId).toBe(n.id);
    expect(sum.body.data.acknowledged).toBe(1);
    // counts are module 16's snapshot (`recipientCount` is written by its fan-out job)
    const snap = (await Notice.findByPk(n.id))!;
    expect(sum.body.data.audience).toBe(Number(snap.recipientCount));
    expect(sum.body.data.percent).toBe(
      Number(snap.recipientCount) > 0 ? (100 / Number(snap.recipientCount)).toFixed(2) : '0.00',
    );
  });

  it('/me/rule-book: published rules only (drafts hidden) and the bye-laws folder documents', async () => {
    const bylaws = await makeFolder(w.sid, {
      systemKey: 'BYLAWS',
      name: 'Bye-laws and policies',
      accessMode: 'ALL_MEMBERS',
    });
    await makeDocument(bylaws, { title: 'Registered bye-laws', category: 'BYLAWS' });
    await makeDocument(bylaws, { title: 'Old bye-laws', category: 'BYLAWS', status: 'ARCHIVED' });
    const r = await w.owners[1]!.c('get', '/me/rule-book');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.rules.map((x: any) => x.ruleKey)).toEqual(['PARKING']);
    expect(r.body.data.rules[0]).toMatchObject({
      isFineable: true,
      defaultFinePaise: 50_000,
      acknowledgedAt: null,
    });
    expect(r.body.data.bylaws).toMatchObject({
      folderId: bylaws.id,
      documents: [{ title: 'Registered bye-laws', versionDate: '2026-12-07' }],
    });
    const staff = await w.c('get', '/me/rule-book');
    expect([staff.status, staff.body.code]).toEqual([403, 'PERMISSION_DENIED']);
  });
});

describe('tenant isolation (BR-23-76)', () => {
  it("another society's rule id is 404 RULE_NOT_FOUND on every rule route", async () => {
    const other = await docWorld('PREMIUM');
    const foreign = await makeRule(other.sid, { ruleKey: 'FOREIGN', status: 'DRAFT' });
    const foreignPub = await makeRule(other.sid, { ruleKey: 'FOREIGN_PUB' });
    const calls: [string, string, unknown][] = [
      ['get', `/rules/${foreign.id}`, undefined],
      ['patch', `/rules/${foreign.id}`, { version: 1, title: 'Stolen title' }],
      ['delete', `/rules/${foreign.id}`, { version: 1 }],
      ['post', `/rules/${foreign.id}/new-version`, {}],
      ['post', `/rules/${foreign.id}/publish`, { version: 1 }],
      ['post', `/rules/${foreignPub.id}/retire`, { reason: 'Retired by a stranger' }],
      ['get', `/rules/${foreignPub.id}/ack-summary`, undefined],
    ];
    for (const [m, p, b] of calls) {
      const res = await w.c(m as never, p, b);
      expect([m, p, res.status, res.body.code]).toEqual([m, p, 404, 'RULE_NOT_FOUND']);
    }
    expect((await SocietyRule.findByPk(foreign.id))!.status).toBe('DRAFT');
    expect((await SocietyRule.findByPk(foreignPub.id))!.status).toBe('PUBLISHED');
  });
});

describe('seed (section 16, README 6)', () => {
  it('ensureSeeded runs the rules step; the demo seed publishes NOISE and adds one NOTICE_SENT violation, idempotently', async () => {
    expect(await ensureSeeded(w.sid)).toContain('rules');
    expect(await SocietyRule.count({ where: { societyId: w.sid } })).toBe(6);
    const first = await seedRulebookFor([w.sid], w.sid);
    expect(first.created).toEqual(['NOISE published', `violation of ${w.units[0]!.label} in NOTICE_SENT`]);
    const noise = (await SocietyRule.findOne({ where: { societyId: w.sid, ruleKey: 'NOISE' } }))!;
    expect(noise).toMatchObject({ status: 'PUBLISHED', defaultFinePaise: 100_000, maxFinePaise: 500_000 });
    const v = (await RuleViolation.findOne({ where: { societyId: w.sid } }))!;
    expect(v).toMatchObject({ status: 'NOTICE_SENT', ruleKey: 'NOISE', responseDueOn: '2026-12-14' });
    const again = await seedRulebookFor([w.sid], w.sid);
    expect(again.created).toEqual([]);
    expect(await RuleViolation.count({ where: { societyId: w.sid } })).toBe(1);
    const list = await w.c('get', '/rules', undefined, { query: { ruleKey: 'NOISE' } });
    expect(list.body.data[0]).toMatchObject({ latestStatus: 'PUBLISHED', openViolations: 1 });
  });
});
