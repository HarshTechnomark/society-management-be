import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AuditLog,
  ComplianceItem,
  ComplianceOccurrence,
  InboxItem,
  Notification,
  SocietyMember,
  closeDb,
  sequelize,
} from '../../../src/models';
import { setNow } from '../../../src/lib/clock';
import { endMember, setAccessPorts } from '../../../src/modules/access-control/access-control.public';
import { AUDIT, NOTIFY } from '../../../src/modules/documents/documents.constants';
import {
  compliance,
  complianceReports,
  documentsHooks,
} from '../../../src/modules/documents/documents.public';
import { docTx } from '../../../src/modules/documents/documents.shared';
import { seedComplianceFor } from '../../../src/modules/documents/documents.compliance.seed';
import { clearCommunicationRows } from '../../helpers/communication';
import {
  docWorld,
  makeComplianceItem,
  makeDocument,
  makeFolder,
  makeOccurrence,
  resetDocuments,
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
const occs = async (itemId: number) =>
  ComplianceOccurrence.findAll({ where: { itemId }, order: [['dueDate', 'ASC']] });

describe('module 23 part 23.5: public API (8.11, BR-23-69..71) and module 24 reports', () => {
  let w: DocWorld;
  let other: DocWorld;
  beforeAll(async () => {
    await resetDocuments();
    w = await docWorld('PREMIUM');
    other = await docWorld('PREMIUM');
  }, 180_000);
  beforeEach(async () => {
    setNow('2026-12-07T04:30:00Z');
    await ComplianceOccurrence.destroy({ where: {} });
    await ComplianceItem.destroy({ where: {}, force: true });
    await clearCommunicationRows();
  });
  const asset = (over: Record<string, unknown> = {}) => ({
    sourceModule: 'vendors',
    sourceType: 'asset',
    sourceId: 41,
    itemType: 'LIFT_LICENCE',
    title: 'Lift licence: Tower A lift 1',
    dueDate: '2027-03-31',
    reference: 'LIFT/A/2026',
    ...over,
  });
  const upsert = (input: Record<string, unknown>, ctx = w.admin) =>
    docTx(t => compliance.upsertFromSource(ctx, input as never, t));

  it('T23-49 upsertFromSource: created; same call is a no-op; 10 days later corrected in place; 40 days later renewed', async () => {
    const { complianceItemId } = await upsert(asset());
    const item = (await ComplianceItem.findByPk(complianceItemId!))!;
    expect(item).toMatchObject({
      recurrence: 'SOURCE',
      category: 'SAFETY',
      itemType: 'LIFT_LICENCE',
      evidenceRequired: true,
      ownerUserId: null,
      sourceModule: 'vendors',
      sourceType: 'asset',
      sourceId: 41,
      sourceReference: 'LIFT/A/2026',
      templateKey: null,
      status: 'ACTIVE',
      verifyLocally: true,
    });
    let rows = await occs(item.id);
    expect(rows.map(o => [o.dueDate, o.status, o.periodLabel])).toEqual([
      ['2027-03-31', 'UPCOMING', 'Due 31 Mar 2027'],
    ]);
    const audits = await AuditLog.count({ where: { entityType: 'compliance_item' } });
    expect(await upsert(asset())).toEqual({ complianceItemId: item.id });
    expect(await AuditLog.count({ where: { entityType: 'compliance_item' } })).toBe(audits);
    expect((await ComplianceItem.findByPk(item.id))!.version).toBe(1);
    // corrected: 10 days later
    await upsert(asset({ dueDate: '2027-04-10' }));
    rows = await occs(item.id);
    expect(rows.map(o => [o.id, o.dueDate, o.status])).toEqual([[rows[0]!.id, '2027-04-10', 'UPCOMING']]);
    const firstId = rows[0]!.id;
    // renewed: 40 days later, new reference and title
    await upsert(asset({ dueDate: '2027-05-20', reference: 'LIFT/A/2027', title: 'Lift licence: lift 1' }));
    rows = await occs(item.id);
    expect(rows.map(o => [o.id === firstId, o.dueDate, o.status])).toEqual([
      [true, '2027-04-10', 'COMPLETED'],
      [false, '2027-05-20', 'UPCOMING'],
    ]);
    expect(rows[0]).toMatchObject({
      closedBySource: true,
      completionNote: 'Renewed by source',
      completedOn: '2026-12-07',
      completedBy: null,
      certificateNo: 'LIFT/A/2027',
    });
    expect(await ComplianceItem.findByPk(item.id)).toMatchObject({
      title: 'Lift licence: lift 1',
      sourceReference: 'LIFT/A/2027',
      version: 2,
    });
    // an earlier date is a correction too
    await upsert(asset({ dueDate: '2027-05-01', reference: 'LIFT/A/2027', title: 'Lift licence: lift 1' }));
    expect((await occs(item.id)).map(o => o.dueDate)).toEqual(['2027-04-10', '2027-05-01']);
  });

  it('BR-23-69 validation, truncation, plan without the calendar (null) and tenant scope', async () => {
    for (const bad of [
      asset({ sourceModule: 'Vendors' }),
      asset({ sourceType: 'a' }),
      asset({ itemType: 'BOILER' }),
      asset({ title: 'ab' }),
      asset({ dueDate: '2027-02-30' }),
      asset({ reference: 'x'.repeat(61) }),
    ])
      await expect(upsert(bad)).rejects.toMatchObject({ status: 400, code: 'VALIDATION_FAILED' });
    const long = await upsert(asset({ title: 'T'.repeat(170), reference: null }));
    const item = (await ComplianceItem.findByPk(long.complianceItemId!))!;
    expect([item.title.length, item.sourceReference]).toEqual([150, null]);
    const starter = await docWorld('STARTER');
    expect(await upsert(asset(), starter.admin)).toEqual({ complianceItemId: null });
    expect(await ComplianceItem.count({ where: { societyId: starter.sid } })).toBe(0);
    const theirs = await upsert(asset(), other.admin);
    expect(theirs.complianceItemId).not.toBe(item.id);
    await docTx(t =>
      compliance.closeFromSource(w.admin, { sourceModule: 'vendors', sourceType: 'asset', sourceId: 41 }, t),
    );
    expect((await ComplianceItem.findByPk(theirs.complianceItemId!))!.status).toBe('ACTIVE');
  }, 180_000);

  it('BR-23-70 closeFromSource: item CLOSED, open occurrences NOT_APPLICABLE by source; unknown source no-op; idempotent; upsert reopens', async () => {
    const { complianceItemId: id } = await upsert(asset());
    const key = { sourceModule: 'vendors', sourceType: 'asset', sourceId: 41 };
    await docTx(t => compliance.closeFromSource(w.admin, key, t));
    const item = (await ComplianceItem.findByPk(id!))!;
    expect([item.status, !!item.closedAt, item.version]).toEqual(['CLOSED', true, 2]);
    const [o] = await occs(id!);
    expect(o).toMatchObject({
      status: 'NOT_APPLICABLE',
      closedBySource: true,
      notApplicableReason: 'Closed by source',
    });
    const closed = await AuditLog.count({ where: { action: AUDIT.complianceItemClosed } });
    await docTx(t => compliance.closeFromSource(w.admin, key, t));
    expect(await AuditLog.count({ where: { action: AUDIT.complianceItemClosed } })).toBe(closed);
    await docTx(t => compliance.closeFromSource(w.admin, { ...key, sourceId: 999 }, t));
    // reopened by the source with the same date: the row the source closed opens again
    await upsert(asset());
    expect((await ComplianceItem.findByPk(id!))!.status).toBe('ACTIVE');
    expect((await occs(id!)).map(r => [r.dueDate, r.status, r.closedBySource])).toEqual([
      ['2027-03-31', 'UPCOMING', false],
    ]);
  });

  it('BR-23-70 completeFromSource (module 22 AGM): nearest open occurrence of the first ACTIVE item; idempotent; null without an item', async () => {
    const agm = await makeComplianceItem(w.sid, { itemType: 'AGM', title: 'AGM' });
    const old = await makeOccurrence(agm, {
      dueDate: '2026-09-30',
      status: 'OVERDUE',
      periodLabel: 'FY 2025-26',
    });
    const next = await makeOccurrence(agm, {
      dueDate: '2027-09-30',
      status: 'UPCOMING',
      periodLabel: 'FY 2026-27',
    });
    const folder = await makeFolder(w.sid);
    const minutes = await makeDocument(folder, { category: 'MINUTES' });
    const input = {
      itemType: 'AGM',
      completedOn: '2026-12-05',
      reference: 'AGM-2026',
      evidenceDocumentId: minutes.id,
      note: 'Minutes approved',
      sourceModule: 'governance',
    };
    const out = await docTx(t => compliance.completeFromSource(w.admin, input, t));
    expect(out).toEqual({ occurrenceId: old.id });
    expect(await ComplianceOccurrence.findByPk(old.id)).toMatchObject({
      status: 'COMPLETED',
      completedOn: '2026-12-05',
      closedBySource: true,
      evidenceDocumentId: minutes.id,
      certificateNo: 'AGM-2026',
      completionNote: 'Minutes approved',
      completedBy: null,
    });
    expect(await docTx(t => compliance.completeFromSource(w.admin, input, t))).toEqual({
      occurrenceId: old.id,
    });
    expect((await ComplianceOccurrence.findByPk(next.id))!.status).toBe('UPCOMING');
    expect(await recipients(NOTIFY.complianceCompleted)).toEqual([w.secretary.userId]);
    expect(
      await docTx(t => compliance.completeFromSource(w.admin, { ...input, itemType: 'ANNUAL_RETURN' }, t)),
    ).toBeNull();
    const foreignDoc = await makeDocument(await makeFolder(other.sid));
    await expect(
      docTx(t =>
        compliance.completeFromSource(
          w.admin,
          { ...input, completedOn: '2026-12-06', evidenceDocumentId: foreignDoc.id },
          t,
        ),
      ),
    ).rejects.toMatchObject({ status: 400 });
    await agm.update({ status: 'PAUSED' });
    expect(
      await docTx(t => compliance.completeFromSource(w.admin, { ...input, completedOn: '2026-12-06' }, t)),
    ).toBeNull();
  });

  it('module 24 complianceReports.status and expiringCount', async () => {
    const item = await makeComplianceItem(w.sid);
    await makeOccurrence(item, { dueDate: '2026-11-30', status: 'UPCOMING' });
    await makeOccurrence(item, { dueDate: '2026-12-20', status: 'UPCOMING' });
    await makeOccurrence(item, { dueDate: '2027-04-30', status: 'UPCOMING' });
    await makeOccurrence(item, { dueDate: '2026-06-30', status: 'COMPLETED' });
    const foreign = await makeComplianceItem(other.sid);
    await makeOccurrence(foreign, { dueDate: '2026-11-30', status: 'UPCOMING' });
    const all = await complianceReports.status(w.sid, '2026-12-07', {}, {});
    expect(all.total).toBe(4);
    expect(all.totals).toMatchObject({ OVERDUE: 1, DUE: 1, UPCOMING: 1, COMPLETED: 1, NOT_APPLICABLE: 0 });
    expect(all.rows[0] as any).toMatchObject({ dueDate: '2026-06-30', status: 'COMPLETED' });
    const overdue = await complianceReports.status(
      w.sid,
      '2026-12-07',
      { status: 'OVERDUE,DUE' },
      { page: 1, limit: 1 },
    );
    expect([
      overdue.total,
      overdue.rows.length,
      (overdue.rows[0] as any).dueDate,
      (overdue.rows[0] as any).daysLeft,
    ]).toEqual([2, 1, '2026-11-30', -7]);
    // as of an earlier date the November row was still upcoming
    const asOf = await complianceReports.status(
      w.sid,
      '2026-09-01',
      { from: '2026-11-01', to: '2026-11-30' },
      {},
    );
    expect((asOf.rows as any[]).map(r => r.status)).toEqual(['UPCOMING']);
    expect(await complianceReports.expiringCount(w.sid, 30)).toEqual({ expiring: 1, overdue: 1 });
    expect(await complianceReports.expiringCount(w.sid, 200)).toEqual({ expiring: 2, overdue: 1 });
  });

  it('T23-51 onMemberEnded through module 03 endMember: owner and backup set to null, the Secretary notified', async () => {
    const owned = await makeComplianceItem(w.sid, { ownerUserId: w.committee.userId, title: 'Owned item' });
    await makeOccurrence(owned, { dueDate: '2027-01-31' });
    const backed = await makeComplianceItem(w.sid, { ownerUserId: w.secretary.userId, title: 'Backed item' });
    await backed.update({ backupUserId: w.committee.userId });
    const untouched = await makeComplianceItem(w.sid, { ownerUserId: w.secretary.userId });
    setAccessPorts({
      documents: { onMemberEnded: (sid, uid, t) => documentsHooks.onMemberEnded(sid, uid, t) },
    });
    try {
      const m = (await SocietyMember.findOne({ where: { societyId: w.sid, userId: w.committee.userId } }))!;
      await sequelize.transaction(t => endMember(w.admin, m.id!, 'Left the committee', t));
    } finally {
      setAccessPorts({ documents: { onMemberEnded: async () => {} } });
    }
    expect(await ComplianceItem.findByPk(owned.id)).toMatchObject({ ownerUserId: null, version: 2 });
    expect(await ComplianceItem.findByPk(backed.id)).toMatchObject({
      ownerUserId: w.secretary.userId,
      backupUserId: null,
      version: 2,
    });
    expect((await ComplianceItem.findByPk(untouched.id))!.version).toBe(1);
    expect(await recipients(NOTIFY.complianceDueSoon)).toEqual([w.secretary.userId]);
    expect(
      await AuditLog.count({
        where: { action: AUDIT.complianceItemUpdated, entityId: [owned.id, backed.id] },
      }),
    ).toBe(2);
    // nothing owned: no-op
    await docTx(t => documentsHooks.onMemberEnded(w.sid, w.owners[0]!.userId, t));
  });

  it('demo seed: AGM, statutory audit, fire NOC and lift licence once; a plan without the calendar is skipped', async () => {
    const first = await seedComplianceFor(w.sid);
    expect(first.created).toHaveLength(4);
    const items = await ComplianceItem.findAll({ where: { societyId: w.sid }, order: [['id', 'ASC']] });
    expect(items.map(i => i.templateKey)).toEqual(['AGM', 'STATUTORY_AUDIT', 'FIRE_NOC', 'LIFT_LICENCE']);
    expect(await ComplianceOccurrence.count({ where: { societyId: w.sid } })).toBeGreaterThanOrEqual(4);
    expect((await seedComplianceFor(w.sid)).created).toEqual([]);
    const starter = await docWorld('STARTER');
    expect(await seedComplianceFor(starter.sid)).toEqual({
      created: [],
      skipped: ['plan has no compliance calendar'],
    });
  }, 180_000);
});
