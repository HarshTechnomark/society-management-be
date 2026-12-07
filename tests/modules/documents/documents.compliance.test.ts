import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AuditLog,
  ComplianceItem,
  ComplianceOccurrence,
  Document,
  DocumentFolder,
  InboxItem,
  Notification,
  closeDb,
} from '../../../src/models';
import { setNow } from '../../../src/lib/clock';
import { AUDIT, NOTIFY, PERM } from '../../../src/modules/documents/documents.constants';
import {
  addMonthsClamped,
  dueDatesBetween,
  fyRelativeDue,
} from '../../../src/modules/documents/documents.compliance.core';
import { createItem } from '../../../src/modules/documents/documents.compliance.service';
import { documentsPortCalls, setDocumentsPorts } from '../../../src/modules/documents/documents.ports';
import { idem } from '../../helpers/access';
import {
  docWorld,
  makeComplianceItem,
  makeDocument,
  makeFile,
  makeFolder,
  makeOccurrence,
  resetDocuments,
  sctx,
  type DocWorld,
} from '../../helpers/documents';

afterAll(closeDb);

const recipients = async (templateKey: string): Promise<number[]> => {
  const [a, b] = await Promise.all([
    InboxItem.findAll({ where: { templateKey }, attributes: ['userId'] }),
    Notification.findAll({ where: { templateKey }, attributes: ['userId'] }),
  ]);
  return [...new Set([...a, ...b].map(x => x.userId).filter((x): x is number => !!x))].sort((x, y) => x - y);
};
const audits = (action: string) => AuditLog.count({ where: { action } });

/** 23.1 seam stand-in: one document per source (`compliance/occurrence/id`) in a COMPLIANCE folder, each file a further version. */
function fakeLibrary(sid: () => number) {
  const calls: Record<string, unknown>[] = [];
  const docs = new Map<number, { id: number; versions: number }>();
  let folder: DocumentFolder | null = null;
  setDocumentsPorts({
    library: {
      fileFromSource: async (_ctx, input) => {
        calls.push(input as never);
        const known = docs.get(input.sourceId);
        if (known) {
          known.versions += 1;
          return { documentId: known.id, versionNo: known.versions };
        }
        folder ??= await makeFolder(sid(), { systemKey: 'COMPLIANCE', name: 'Compliance evidence' });
        const doc = await makeDocument(folder, {
          title: input.title,
          category: input.category as never,
          source: { module: input.sourceModule, type: input.sourceType, id: input.sourceId },
        });
        docs.set(input.sourceId, { id: doc.id, versions: 1 });
        return { documentId: doc.id, versionNo: 1 };
      },
    },
  });
  return calls;
}

describe('module 23 part 23.5: schedules (BR-23-62, pure)', () => {
  it('T23-45 monthly from 31 January clamps from the anchor; FY_END_RELATIVE: last day of the month after the FY end (T23-44)', () => {
    const monthly = {
      recurrence: 'MONTHLY' as const,
      anchorDate: '2027-01-31',
      relativeMonths: null,
      relativeDays: null,
    };
    expect(dueDatesBetween(monthly, '2027-01-01', '2027-04-30').map(d => d.dueDate)).toEqual([
      '2027-01-31',
      '2027-02-28',
      '2027-03-31',
      '2027-04-30',
    ]);
    expect(addMonthsClamped('2028-01-31', 1)).toBe('2028-02-29');
    expect(fyRelativeDue(2026, 6, 0)).toBe('2026-09-30');
    expect(fyRelativeDue(2026, 3, 0)).toBe('2026-06-30');
    expect(fyRelativeDue(2026, 7, 0)).toBe('2026-10-31');
    expect(fyRelativeDue(2026, 6, -5)).toBe('2026-09-25');
    const agm = {
      recurrence: 'FY_END_RELATIVE' as const,
      anchorDate: null,
      relativeMonths: 6,
      relativeDays: 0,
    };
    expect(dueDatesBetween(agm, '2026-01-01', '2027-12-31')).toEqual([
      { dueDate: '2026-09-30', periodLabel: 'FY 2025-26' },
      { dueDate: '2027-09-30', periodLabel: 'FY 2026-27' },
    ]);
    const half = {
      recurrence: 'HALF_YEARLY' as const,
      anchorDate: '2026-08-31',
      relativeMonths: null,
      relativeDays: null,
    };
    expect(dueDatesBetween(half, '2026-01-01', '2027-12-31').map(d => d.periodLabel)).toEqual([
      'Half-year Aug 2026',
      'Half-year Feb 2027',
      'Half-year Aug 2027',
    ]);
    expect(
      dueDatesBetween(
        { recurrence: 'ONE_TIME', anchorDate: '2027-03-01', relativeMonths: null, relativeDays: null },
        '2026-01-01',
        '2027-12-31',
      ),
    ).toEqual([{ dueDate: '2027-03-01', periodLabel: 'Due 1 Mar 2027' }]);
  });
});

describe('module 23 part 23.5: compliance calendar routes (8.10)', () => {
  let w: DocWorld;
  let other: DocWorld;
  beforeAll(async () => {
    await resetDocuments();
    other = await docWorld('PREMIUM');
  }, 180_000);
  beforeEach(async () => {
    setNow('2026-12-07T04:30:00Z');
    await ComplianceOccurrence.destroy({ where: {} });
    await ComplianceItem.destroy({ where: {}, force: true });
    documentsPortCalls.length = 0;
    setDocumentsPorts();
  });
  beforeAll(async () => {
    w = await docWorld('PREMIUM');
  }, 180_000);

  const create = (body: Record<string, unknown>, c = w.c) =>
    c('post', '/compliance/items', body, { headers: idem() });
  const custom = (over: Record<string, unknown> = {}) => ({
    title: 'Generator servicing',
    category: 'OPERATIONS',
    itemType: 'OTHER',
    recurrence: 'YEARLY',
    anchorDate: '2027-06-30',
    ...over,
  });

  it('GET /compliance/templates: the 13 templates of 7.13 with the BR-23-61 disclaimer', async () => {
    const res = await w.c('get', '/compliance/templates');
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(13);
    const agm = res.body.data.find((t: any) => t.templateKey === 'AGM');
    expect(agm).toMatchObject({
      recurrence: 'FY_END_RELATIVE',
      relativeMonths: 6,
      relativeDays: 0,
      leadDays: 60,
      reminderDays: [30, 7, 1],
      evidenceRequired: true,
      needsAnchor: false,
      verifyLocally: true,
    });
    expect(agm.disclaimer).toMatch(/Rules vary by state/);
    expect(res.body.data.find((t: any) => t.templateKey === 'FIRE_NOC').needsAnchor).toBe(true);
    expect(res.body.data.find((t: any) => t.templateKey === 'INCOME_TAX_RETURN').needsAnchor).toBe(false);
    expect(res.body.data.find((t: any) => t.templateKey === 'PEST_CONTROL').evidenceRequired).toBe(false);
  });

  it('T23-44 AGM from the template for FY ending 31 March 2026 → due 30 September 2026; the next FY on 30 September 2027', async () => {
    setNow('2026-07-15T04:30:00Z');
    const early = await createItem(sctx(w.society, w.adminId), { templateKey: 'AGM' } as never);
    expect(early.occurrences.map(o => [o.dueDate, o.periodLabel, o.status])).toEqual([
      ['2026-09-30', 'FY 2025-26', 'UPCOMING'],
    ]);
    setNow('2026-12-07T04:30:00Z');
    const res = await create({ templateKey: 'AGM' });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      templateKey: 'AGM',
      title: 'Annual General Meeting',
      category: 'LEGAL',
      itemType: 'AGM',
      recurrence: 'FY_END_RELATIVE',
      anchorDate: null,
      relativeMonths: 6,
      relativeDays: 0,
      leadDays: 60,
      evidenceRequired: true,
      verifyLocally: true,
      status: 'ACTIVE',
      canClose: false,
      openCount: 1,
      source: null,
      version: 1,
    });
    // 30 Sep 2026 is more than 60 days back: not generated; 30 Sep 2027 is
    expect(res.body.data.occurrences.map((o: any) => [o.dueDate, o.periodLabel])).toEqual([
      ['2027-09-30', 'FY 2026-27'],
    ]);
    expect(res.body.data.nextOccurrence).toMatchObject({ dueDate: '2027-09-30', status: 'UPCOMING' });
    expect(await audits(AUDIT.complianceItemCreated)).toBeGreaterThanOrEqual(2);
  });

  it('T23-45 custom monthly item anchored 31 January: 31 Jan, 28 Feb, 31 Mar … up to 12 months ahead', async () => {
    const res = await create(
      custom({ recurrence: 'MONTHLY', anchorDate: '2027-01-31', evidenceRequired: false }),
    );
    expect(res.status).toBe(201);
    const dates = res.body.data.occurrences.map((o: any) => o.dueDate);
    expect(dates.slice(0, 3)).toEqual(['2027-01-31', '2027-02-28', '2027-03-31']);
    expect(dates.at(-1)).toBe('2027-11-30');
    expect(res.body.data.occurrences[0]).toMatchObject({
      periodLabel: 'Jan 2027',
      status: 'UPCOMING',
      evidenceRequired: false,
    });
    expect(res.body.data.canClose).toBe(true);
  });

  it('BR-23-63 late start: an occurrence up to 60 days back is generated OVERDUE; one within lead days is DUE', async () => {
    const res = await create(custom({ recurrence: 'MONTHLY', anchorDate: '2026-10-15', leadDays: 10 }));
    expect(res.body.data.occurrences.slice(0, 3).map((o: any) => [o.dueDate, o.status, o.daysLeft])).toEqual([
      ['2026-10-15', 'OVERDUE', -53],
      ['2026-11-15', 'OVERDUE', -22],
      ['2026-12-15', 'DUE', 8],
    ]);
    const stored = await ComplianceOccurrence.findAll({
      where: { itemId: res.body.data.id },
      order: [['dueDate', 'ASC']],
    });
    expect(stored.slice(0, 4).map(o => o.status)).toEqual(['OVERDUE', 'OVERDUE', 'DUE', 'UPCOMING']);
  });

  it('create validation: schedule, templates (422 RECURRENCE_INVALID), owners (422 OWNER_NOT_ELIGIBLE), defaults', async () => {
    expect((await create(custom({ anchorDate: undefined }))).status).toBe(400);
    expect((await create({ title: 'No type' })).status).toBe(400);
    expect((await create(custom({ recurrence: 'SOURCE' }))).status).toBe(400);
    expect((await create(custom({ reminderDays: [7, 7] }))).status).toBe(400);
    expect((await create(custom({ leadDays: 181 }))).status).toBe(400);
    expect((await create({ templateKey: 'NOPE_KEY' })).status).toBe(400);
    const fire = await create({ templateKey: 'FIRE_NOC' });
    expect([fire.status, fire.body.code]).toEqual([422, 'RECURRENCE_INVALID']);
    const fy = await create(
      custom({ recurrence: 'FY_END_RELATIVE', anchorDate: undefined, relativeMonths: 2 }),
    );
    expect([fy.status, fy.body.data.anchorDate, fy.body.data.relativeDays]).toEqual([201, null, 0]);
    // income tax: the template suggests 31 October
    const itr = await create({ templateKey: 'INCOME_TAX_RETURN' });
    expect([itr.status, itr.body.data.anchorDate, itr.body.data.leadDays]).toEqual([201, '2027-10-31', 45]);
    const tpl = await create({
      templateKey: 'FIRE_NOC',
      anchorDate: '2027-01-15',
      leadDays: 20,
      title: 'Fire NOC tower A',
    });
    expect(tpl.body.data).toMatchObject({
      title: 'Fire NOC tower A',
      recurrence: 'HALF_YEARLY',
      leadDays: 20,
      category: 'SAFETY',
    });
    const resident = await create(custom({ ownerUserId: w.owners[0]!.userId }));
    expect([resident.status, resident.body.code]).toEqual([422, 'OWNER_NOT_ELIGIBLE']);
    const same = await create(custom({ ownerUserId: w.committee.userId, backupUserId: w.committee.userId }));
    expect(same.status).toBe(400);
    const ok = await create(custom({ ownerUserId: w.committee.userId, backupUserId: w.secretary.userId }));
    expect(ok.status).toBe(201);
    expect(ok.body.data.owner).toEqual({ id: w.committee.userId, name: 'Committee Member' });
    expect(ok.body.data.backup).toEqual({ id: w.secretary.userId, name: 'Secretary' });
    expect(ok.body.data).toMatchObject({ leadDays: 30, reminderDays: [30, 7, 1], evidenceRequired: true });
  });

  it('PATCH: schedule change regenerates UPCOMING (DUE kept); version, closed item and owners', async () => {
    const res = await create(custom({ recurrence: 'MONTHLY', anchorDate: '2026-12-20', leadDays: 30 }));
    const id = res.body.data.id;
    expect(res.body.data.occurrences[0]).toMatchObject({ dueDate: '2026-12-20', status: 'DUE' });
    const stale = await w.c('patch', `/compliance/items/${id}`, { version: 9, title: 'Renamed item' });
    expect([stale.status, stale.body.code]).toEqual([409, 'STALE_VERSION']);
    const p = await w.c('patch', `/compliance/items/${id}`, { version: 1, anchorDate: '2027-01-05' });
    expect(p.status).toBe(200);
    expect(p.body.data.version).toBe(2);
    const dates = p.body.data.occurrences.map((o: any) => o.dueDate);
    expect(dates.slice(0, 3)).toEqual(['2026-12-20', '2027-01-05', '2027-02-05']);
    expect(dates).not.toContain('2027-01-20');
    const noop = await w.c('patch', `/compliance/items/${id}`, { version: 2, title: 'Generator servicing' });
    expect(noop.body.data.version).toBe(2);
    const bad = await w.c('patch', `/compliance/items/${id}`, {
      version: 2,
      ownerUserId: w.owners[1]!.userId,
    });
    expect([bad.status, bad.body.code]).toEqual([422, 'OWNER_NOT_ELIGIBLE']);
    const toFy = await w.c('patch', `/compliance/items/${id}`, { version: 2, recurrence: 'FY_END_RELATIVE' });
    expect([toFy.status, toFy.body.code]).toEqual([422, 'RECURRENCE_INVALID']);
    expect(
      (
        await w.c('patch', `/compliance/items/${id}`, {
          version: 2,
          leadDays: 30,
          reminderDays: [30, 7, 1],
          extra: 1,
        })
      ).status,
    ).toBe(400);
    const closed = await w.c('post', `/compliance/items/${id}/close`, { version: 2 });
    expect(closed.body.data.status).toBe('CLOSED');
    const after = await w.c('patch', `/compliance/items/${id}`, { version: 3, title: 'Too late now' });
    expect([after.status, after.body.code]).toEqual([409, 'INVALID_STATE']);
    expect(await audits(AUDIT.complianceItemUpdated)).toBeGreaterThanOrEqual(1);
  });

  it('pause, resume, close: "Close" applies to custom items only (no template, no source); open occurrences become NOT_APPLICABLE', async () => {
    const tpl = await create({ templateKey: 'LIFT_LICENCE', anchorDate: '2027-03-31' });
    const tid = tpl.body.data.id;
    const noClose = await w.c('post', `/compliance/items/${tid}/close`, { version: 1 });
    expect([noClose.status, noClose.body.code]).toEqual([409, 'INVALID_STATE']);
    const src = await makeComplianceItem(w.sid, { source: { module: 'vendors', type: 'asset', id: 77 } });
    expect((await w.c('post', `/compliance/items/${src.id}/close`, { version: 1 })).body.code).toBe(
      'INVALID_STATE',
    );
    const paused = await w.c('post', `/compliance/items/${tid}/pause`, {
      version: 1,
      reason: 'Lift replaced',
    });
    expect(paused.body.data).toMatchObject({ status: 'PAUSED', version: 2 });
    expect((await w.c('post', `/compliance/items/${tid}/pause`, { version: 2 })).body.code).toBe(
      'INVALID_STATE',
    );
    const resumed = await w.c('post', `/compliance/items/${tid}/resume`, { version: 2 });
    expect(resumed.body.data).toMatchObject({ status: 'ACTIVE', version: 3, openCount: 1 });
    const c = await create(custom({ recurrence: 'QUARTERLY', anchorDate: '2027-01-10' }));
    const closed = await w.c('post', `/compliance/items/${c.body.data.id}/close`, {
      version: 1,
      reason: 'Generator sold',
    });
    expect(closed.body.data).toMatchObject({
      status: 'CLOSED',
      openCount: 0,
      nextOccurrence: null,
      canClose: false,
    });
    expect(closed.body.data.closedAt).toBeTruthy();
    expect(new Set(closed.body.data.occurrences.map((o: any) => o.status))).toEqual(
      new Set(['NOT_APPLICABLE']),
    );
    expect(closed.body.data.occurrences[0].notApplicableReason).toBe('Item closed: Generator sold');
    expect((await w.c('post', `/compliance/items/${c.body.data.id}/close`, { version: 2 })).body.code).toBe(
      'INVALID_STATE',
    );
    expect(await audits(AUDIT.complianceItemPaused)).toBe(1);
    expect(await audits(AUDIT.complianceItemResumed)).toBe(1);
  });

  it('T23-47 complete: evidence required (422 EVIDENCE_REQUIRED); 400 days before due or in the future (422 COMPLETION_DATE_INVALID)', async () => {
    fakeLibrary(() => w.sid);
    const item = await create(custom({ anchorDate: '2027-01-31' }));
    const occ = item.body.data.occurrences[0];
    const url = `/compliance/occurrences/${occ.id}/complete`;
    const post = (body: Record<string, unknown>) =>
      w.c('post', url, { version: 1, ...body }, { headers: idem() });
    const none = await post({ completedOn: '2026-12-01' });
    expect([none.status, none.body.code]).toEqual([422, 'EVIDENCE_REQUIRED']);
    const f = makeFile(w.sid);
    const early = await post({ completedOn: '2025-12-27', evidenceFileIds: [f] });
    expect([early.status, early.body.code]).toEqual([422, 'COMPLETION_DATE_INVALID']);
    const future = await post({ completedOn: '2026-12-08', evidenceFileIds: [f] });
    expect([future.status, future.body.code]).toEqual([422, 'COMPLETION_DATE_INVALID']);
    const validBefore = await post({
      completedOn: '2026-12-01',
      evidenceFileIds: [f],
      validUntil: '2026-12-01',
    });
    expect(validBefore.status).toBe(400);
    const tooMany = await post({ completedOn: '2026-12-01', evidenceFileIds: [1, 2, 3, 4, 5, 6] });
    expect(tooMany.status).toBe(400);
    const foreign = await post({ completedOn: '2026-12-01', evidenceFileIds: [makeFile(other.sid)] });
    expect([foreign.status, foreign.body.code]).toEqual([422, 'FILE_NOT_LINKABLE']);
    expect((await ComplianceOccurrence.findByPk(occ.id))!.status).toBe('UPCOMING');
  });

  it('T23-48 complete with evidence and validUntil on a yearly item: document in COMPLIANCE, files as versions, next occurrences from validUntil', async () => {
    const calls = fakeLibrary(() => w.sid);
    const item = await create(
      custom({
        itemType: 'LIFT_LICENCE',
        category: 'SAFETY',
        anchorDate: '2027-01-31',
        title: 'Lift licence',
      }),
    );
    const occ = item.body.data.occurrences[0];
    const files = [makeFile(w.sid), makeFile(w.sid)];
    const res = await w.c(
      'post',
      `/compliance/occurrences/${occ.id}/complete`,
      {
        version: 1,
        completedOn: '2026-12-05',
        evidenceFileIds: files,
        certificateNo: 'LIFT/2026/77',
        validUntil: '2027-11-30',
        note: 'Inspected',
      },
      { headers: idem() },
    );
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      status: 'COMPLETED',
      completedOn: '2026-12-05',
      completedBy: { id: w.adminId },
      certificateNo: 'LIFT/2026/77',
      validUntil: '2027-11-30',
      completionNote: 'Inspected',
      canComplete: false,
      version: 2,
    });
    expect(
      calls.map(c => [c.folderKey, c.category, c.fileId, c.sourceModule, c.sourceType, c.sourceId]),
    ).toEqual([
      ['COMPLIANCE', 'LICENCE', files[0], 'compliance', 'occurrence', occ.id],
      ['COMPLIANCE', 'LICENCE', files[1], 'compliance', 'occurrence', occ.id],
    ]);
    expect(calls[0]!.title).toBe(`Lift licence · ${occ.periodLabel}`);
    const doc = await Document.findByPk(res.body.data.evidenceDocumentId);
    expect(doc!.validUntil).toBe('2027-11-30');
    expect(documentsPortCalls.filter(c => c.fn === 'files.link').map(c => (c.input as any).owner)).toEqual([
      'compliance_occurrence',
    ]);
    const detail = await w.c('get', `/compliance/items/${item.body.data.id}`);
    expect(detail.body.data.anchorDate).toBe('2027-11-30');
    expect(detail.body.data.occurrences.map((o: any) => [o.dueDate, o.status])).toEqual([
      ['2027-01-31', 'COMPLETED'],
      ['2027-11-30', 'UPCOMING'],
    ]);
    expect(await recipients(NOTIFY.complianceCompleted)).toEqual([w.secretary.userId]);
    const again = await w.c(
      'post',
      `/compliance/occurrences/${occ.id}/complete`,
      { version: 2, completedOn: '2026-12-05', evidenceFileIds: [makeFile(w.sid)] },
      { headers: idem() },
    );
    expect([again.status, again.body.code]).toEqual([409, 'INVALID_STATE']);
    const audit = await AuditLog.findOne({ where: { action: AUDIT.occurrenceCompleted, entityId: occ.id } });
    expect(audit).toBeTruthy();
    expect(JSON.stringify(audit!.get({ plain: true }))).not.toContain('Inspected');
  });

  it('completion without evidence when the item does not need it: no document; FY categories get the financial year', async () => {
    const calls = fakeLibrary(() => w.sid);
    const pest = await create(custom({ evidenceRequired: false, anchorDate: '2026-12-10' }));
    const occ = pest.body.data.occurrences[0];
    const res = await w.c(
      'post',
      `/compliance/occurrences/${occ.id}/complete`,
      { version: 1, completedOn: '2026-12-07' },
      { headers: idem() },
    );
    expect(res.body.data).toMatchObject({ status: 'COMPLETED', evidenceDocumentId: null });
    expect(calls).toHaveLength(0);
    const audit = await create(
      custom({
        itemType: 'STATUTORY_AUDIT',
        category: 'FINANCIAL',
        recurrence: 'FY_END_RELATIVE',
        anchorDate: undefined,
        relativeMonths: 9,
      }),
    );
    const o2 = audit.body.data.occurrences[0];
    expect(o2.dueDate).toBe('2026-12-31');
    await w.c(
      'post',
      `/compliance/occurrences/${o2.id}/complete`,
      { version: 1, completedOn: '2026-12-07', evidenceFileIds: [makeFile(w.sid)] },
      { headers: idem() },
    );
    expect(calls[0]).toMatchObject({ category: 'AUDIT_REPORT', financialYear: '2025-26' });
  });

  it('README D19: a .view holder completes only as owner or backup; canComplete follows the rule', async () => {
    fakeLibrary(() => w.sid);
    const owned = await create(custom({ ownerUserId: w.committee.userId, evidenceRequired: false }));
    const notOwned = await create(custom({ title: 'Not mine', evidenceRequired: false }));
    const oid = owned.body.data.occurrences[0].id;
    const nid = notOwned.body.data.occurrences[0].id;
    const asCommittee = await w.committee.c('get', `/compliance/occurrences/${oid}`);
    expect(asCommittee.body.data.canComplete).toBe(true);
    expect((await w.committee.c('get', `/compliance/occurrences/${nid}`)).body.data.canComplete).toBe(false);
    expect((await w.treasurer.c('get', `/compliance/occurrences/${oid}`)).body.data.canComplete).toBe(false);
    expect((await w.c('get', `/compliance/occurrences/${nid}`)).body.data.canComplete).toBe(true);
    const body = { version: 1, completedOn: '2026-12-07' };
    const denied = await w.committee.c('post', `/compliance/occurrences/${nid}/complete`, body, {
      headers: idem(),
    });
    expect([denied.status, denied.body.code]).toEqual([403, 'PERMISSION_DENIED']);
    const treasurer = await w.treasurer.c('post', `/compliance/occurrences/${oid}/complete`, body, {
      headers: idem(),
    });
    expect(treasurer.status).toBe(403);
    const ok = await w.committee.c('post', `/compliance/occurrences/${oid}/complete`, body, {
      headers: idem(),
    });
    expect([ok.status, ok.body.data.completedBy.id]).toEqual([200, w.committee.userId]);
    // .view holders cannot mark not applicable, create, edit or pause
    expect(
      (
        await w.committee.c('post', `/compliance/occurrences/${nid}/not-applicable`, {
          version: 1,
          reason: 'Not needed this year',
        })
      ).status,
    ).toBe(403);
    expect((await create(custom(), w.committee.c)).status).toBe(403);
    expect(
      (
        await w.committee.c('patch', `/compliance/items/${owned.body.data.id}`, {
          version: 1,
          title: 'Nope nope',
        })
      ).status,
    ).toBe(403);
    expect(
      (await w.committee.c('post', `/compliance/items/${owned.body.data.id}/pause`, { version: 1 })).status,
    ).toBe(403);
    // residents and the auditor: residents have no key; the auditor reads only
    expect((await w.owners[0]!.c('get', '/compliance/occurrences')).status).toBe(403);
    expect((await w.auditor.c('get', '/compliance/summary')).status).toBe(200);
    expect(
      (await w.auditor.c('post', `/compliance/occurrences/${nid}/complete`, body, { headers: idem() }))
        .status,
    ).toBe(403);
  });

  it('BR-23-68 not applicable: reason 10-300, open occurrences only, final', async () => {
    const res = await create(custom({ anchorDate: '2027-02-28' }));
    const id = res.body.data.occurrences[0].id;
    const url = `/compliance/occurrences/${id}/not-applicable`;
    expect((await w.c('post', url, { version: 1, reason: 'short' })).status).toBe(400);
    expect((await w.c('post', url, { version: 5, reason: 'Building exempt this year' })).body.code).toBe(
      'STALE_VERSION',
    );
    const ok = await w.c('post', url, { version: 1, reason: 'Building exempt this year' });
    expect(ok.body.data).toMatchObject({
      status: 'NOT_APPLICABLE',
      notApplicableReason: 'Building exempt this year',
      canComplete: false,
      version: 2,
    });
    expect((await w.c('post', url, { version: 2, reason: 'Building exempt this year' })).body.code).toBe(
      'INVALID_STATE',
    );
    expect(await audits(AUDIT.occurrenceNotApplicable)).toBe(1);
  });

  it('GET /compliance/occurrences: computed status filter, item, dates, owner, paging and order', async () => {
    const a = await create(
      custom({
        recurrence: 'MONTHLY',
        anchorDate: '2026-12-20',
        ownerUserId: w.committee.userId,
        evidenceRequired: false,
      }),
    );
    await create(custom({ title: 'Other', anchorDate: '2027-05-31' }));
    // stored UPCOMING but due in 13 days: listed as DUE (computed on read)
    await ComplianceOccurrence.update({ status: 'UPCOMING' }, { where: { itemId: a.body.data.id } });
    const due = await w.c('get', '/compliance/occurrences?status=DUE');
    expect(due.body.data.map((o: any) => o.dueDate)).toEqual(['2026-12-20']);
    expect(due.body.data[0]).toMatchObject({
      status: 'DUE',
      daysLeft: 13,
      itemTitle: 'Generator servicing',
      owner: { id: w.committee.userId },
    });
    const mine = await w.c('get', `/compliance/occurrences?ownerUserId=${w.committee.userId}&limit=5`);
    expect(mine.body.pagination).toMatchObject({ page: 1, limit: 5, total: 12, totalPages: 3 });
    const range = await w.c('get', '/compliance/occurrences?from=2027-05-01&to=2027-05-31');
    expect(range.body.data.map((o: any) => o.itemTitle).sort()).toEqual(['Generator servicing', 'Other']);
    const desc = await w.c('get', `/compliance/occurrences?itemId=${a.body.data.id}&sortOrder=desc&limit=1`);
    expect(desc.body.data[0].dueDate).toBe('2027-11-20');
    expect((await w.c('get', '/compliance/occurrences?status=LATE')).status).toBe(400);
    const items = await w.c('get', `/compliance/items?ownerUserId=${w.committee.userId}`);
    expect(items.body.data.map((i: any) => i.id)).toEqual([a.body.data.id]);
    expect(items.body.data[0]).toMatchObject({
      openCount: 12,
      nextOccurrence: { dueDate: '2026-12-20', status: 'DUE' },
    });
    expect((await w.c('get', '/compliance/items?status=CLOSED')).body.data).toEqual([]);
  });

  it('T23-50 summary and health score: 3 on time, 1 late, 1 overdue → 70; NOT_APPLICABLE excluded; next five due', async () => {
    const item = await makeComplianceItem(w.sid, { anchorDate: '2026-01-15' });
    const mk = async (
      dueDate: string,
      status: 'COMPLETED' | 'OVERDUE' | 'NOT_APPLICABLE',
      completedOn?: string,
    ) => {
      const o = await makeOccurrence(item, { dueDate, status });
      if (completedOn) await o.update({ completedOn });
      return o;
    };
    await mk('2026-01-15', 'COMPLETED', '2026-01-10');
    await mk('2026-03-15', 'COMPLETED', '2026-03-15');
    await mk('2026-05-15', 'COMPLETED', '2026-05-01');
    await mk('2026-07-15', 'COMPLETED', '2026-08-01');
    await mk('2026-09-15', 'OVERDUE');
    await mk('2026-10-15', 'NOT_APPLICABLE');
    await mk('2025-11-15', 'COMPLETED', '2025-11-15'); // outside the 365-day window
    await makeOccurrence(item, { dueDate: '2026-12-20', status: 'UPCOMING' });
    await makeOccurrence(item, { dueDate: '2027-03-15', status: 'UPCOMING' });
    const res = await w.c('get', '/compliance/summary');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      upcoming: 1,
      due: 1,
      overdue: 1,
      completedLast365: 4,
      score: 70,
      scoreBreakdown: { eligible: 5, onTime: 3, late: 1 },
    });
    expect(res.body.data.nextDue.map((o: any) => [o.dueDate, o.status])).toEqual([
      ['2026-09-15', 'OVERDUE'],
      ['2026-12-20', 'DUE'],
      ['2027-03-15', 'UPCOMING'],
    ]);
  });

  it('summary without documents.compliance_health_score (STANDARD): score and breakdown null', async () => {
    const s = await docWorld('STANDARD');
    const res = await s.c('get', '/compliance/summary');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ score: null, scoreBreakdown: null, upcoming: 0, nextDue: [] });
  });

  it("tenant isolation: another society's item and occurrence ids answer 404 NOT_FOUND on every id route", async () => {
    const foreign = await makeComplianceItem(other.sid);
    const occ = await makeOccurrence(foreign);
    const routes: [string, string, unknown?][] = [
      ['get', `/compliance/items/${foreign.id}`],
      ['patch', `/compliance/items/${foreign.id}`, { version: 1, title: 'Hijack attempt' }],
      ['post', `/compliance/items/${foreign.id}/pause`, { version: 1 }],
      ['post', `/compliance/items/${foreign.id}/resume`, { version: 1 }],
      ['post', `/compliance/items/${foreign.id}/close`, { version: 1 }],
      ['get', `/compliance/occurrences/${occ.id}`],
      [
        'post',
        `/compliance/occurrences/${occ.id}/complete`,
        { version: 1, completedOn: '2026-12-07', evidenceFileIds: [makeFile(w.sid)] },
      ],
      [
        'post',
        `/compliance/occurrences/${occ.id}/not-applicable`,
        { version: 1, reason: 'Not ours to change' },
      ],
    ];
    for (const [m, p, body] of routes) {
      const res = await w.c(m as never, p, body, { headers: idem() });
      expect([p, res.status, res.body.code]).toEqual([p, 404, 'NOT_FOUND']);
    }
    expect((await w.c('get', `/compliance/occurrences?itemId=${foreign.id}`)).body.data).toEqual([]);
    expect((await w.c('get', '/compliance/items')).body.data.map((i: any) => i.id)).not.toContain(foreign.id);
    expect((await ComplianceItem.findByPk(foreign.id))!.version).toBe(1);
    expect(PERM.complianceEdit).toBe('documents.compliance.edit');
  });
});
