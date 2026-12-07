import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AuditLog,
  ComplianceItem,
  ComplianceOccurrence,
  InboxItem,
  Notification,
  closeDb,
} from '../../../src/models';
import { setNow } from '../../../src/lib/clock';
import { AUDIT, JOBS, NOTIFY } from '../../../src/modules/documents/documents.constants';
import { runDocumentsJob } from '../../../src/modules/documents/documents.jobs';
import { clearCommunicationRows } from '../../helpers/communication';
import {
  docWorld,
  makeComplianceItem,
  makeOccurrence,
  resetDocuments,
  type DocWorld,
} from '../../helpers/documents';

afterAll(closeDb);

/** userId → count of rows of a template (in-app inbox, or the notification row when the channel has no inbox). */
const sentTo = async (templateKey: string): Promise<Record<number, number>> => {
  const inbox = await InboxItem.findAll({ where: { templateKey }, attributes: ['userId'] });
  const rows = inbox.length
    ? inbox
    : await Notification.findAll({ where: { templateKey }, attributes: ['userId'] });
  const out: Record<number, number> = {};
  for (const r of rows) if (r.userId) out[r.userId] = (out[r.userId] ?? 0) + 1;
  return out;
};
/** 07:00 IST on a date. */
const at = (ymd: string) => setNow(`${ymd}T01:30:00Z`);
const sweep = (sid: number) => runDocumentsJob(JOBS.complianceSweep, { societyId: sid });
const generate = (sid: number) => runDocumentsJob(JOBS.complianceGenerate, { societyId: sid });
const occOf = async (id: number) => (await ComplianceOccurrence.findByPk(id))!;

describe('module 23 part 23.5: compliance jobs (9.1, BR-23-63..66)', () => {
  let w: DocWorld;
  beforeAll(async () => {
    await resetDocuments();
    w = await docWorld('PREMIUM');
  }, 180_000);
  beforeEach(async () => {
    at('2026-12-07');
    await ComplianceOccurrence.destroy({ where: {} });
    await ComplianceItem.destroy({ where: {}, force: true });
    await clearCommunicationRows();
  });

  it('T23-46 sweep: statuses, reminders at [30,7,1] once each, overdue once, escalation Secretary then Chairman once each', async () => {
    const item = await makeComplianceItem(w.sid, {
      ownerUserId: w.committee.userId,
      anchorDate: '2026-12-31',
    });
    const occ = await makeOccurrence(item, { dueDate: '2026-12-31', status: 'UPCOMING' });
    const due = NOTIFY.complianceDueSoon;
    expect(await sweep(w.sid)).toEqual([w.sid]);
    expect(await occOf(occ.id)).toMatchObject({ status: 'DUE', lastReminderOffset: 30, version: 1 });
    expect(await sentTo(due)).toEqual({ [w.committee.userId]: 1 });
    await sweep(w.sid); // same day: nothing new
    expect(await sentTo(due)).toEqual({ [w.committee.userId]: 1 });
    at('2026-12-24');
    await sweep(w.sid);
    expect((await occOf(occ.id)).lastReminderOffset).toBe(7);
    at('2026-12-30');
    await sweep(w.sid);
    expect((await occOf(occ.id)).lastReminderOffset).toBe(1);
    at('2026-12-31');
    await sweep(w.sid);
    expect(await sentTo(due)).toEqual({ [w.committee.userId]: 3 });
    expect(await sentTo(NOTIFY.complianceOverdue)).toEqual({});
    at('2027-01-01');
    await sweep(w.sid);
    const o1 = await occOf(occ.id);
    expect([o1.status, o1.escalationLevel, !!o1.overdueNotifiedAt]).toEqual(['OVERDUE', 0, true]);
    expect(await sentTo(NOTIFY.complianceOverdue)).toEqual({ [w.committee.userId]: 1 });
    at('2027-01-02');
    await sweep(w.sid);
    expect(await sentTo(NOTIFY.complianceOverdue)).toEqual({ [w.committee.userId]: 1 });
    at('2027-01-03'); // 3 days late = compliance.escalateSecretaryDays
    await sweep(w.sid);
    expect((await occOf(occ.id)).escalationLevel).toBe(1);
    expect(await sentTo(NOTIFY.complianceEscalated)).toEqual({ [w.secretary.userId]: 1 });
    at('2027-01-05');
    await sweep(w.sid);
    expect((await occOf(occ.id)).escalationLevel).toBe(1);
    at('2027-01-07'); // 7 days = compliance.escalateChairmanDays
    await sweep(w.sid);
    at('2027-01-09');
    await sweep(w.sid);
    expect((await occOf(occ.id)).escalationLevel).toBe(2);
    expect(await sentTo(NOTIFY.complianceEscalated)).toEqual({ [w.secretary.userId]: 1, [w.adminId]: 1 });
    expect(await AuditLog.count({ where: { action: AUDIT.occurrenceEscalated, entityId: occ.id } })).toBe(2);
    expect(await sentTo(due)).toEqual({ [w.committee.userId]: 3 });
    expect((await occOf(occ.id)).version).toBe(1); // the sweep does not bump version
  });

  it('BR-23-65 no owner: reminders go to documents.compliance.edit holders; a late first sweep sends one reminder (smallest day) and both escalation levels', async () => {
    const item = await makeComplianceItem(w.sid, { anchorDate: '2027-01-01' });
    const soon = await makeOccurrence(item, { dueDate: '2026-12-08', status: 'UPCOMING' });
    const late = await makeOccurrence(item, { dueDate: '2026-11-27', status: 'DUE' });
    await sweep(w.sid);
    expect(await occOf(soon.id)).toMatchObject({ status: 'DUE', lastReminderOffset: 1 });
    const holders = await sentTo(NOTIFY.complianceDueSoon);
    expect(holders[w.adminId]).toBe(1);
    expect(holders[w.secretary.userId]).toBe(1);
    expect(holders[w.committee.userId]).toBeUndefined();
    expect(await occOf(late.id)).toMatchObject({ status: 'OVERDUE', escalationLevel: 2 });
    expect(await sentTo(NOTIFY.complianceEscalated)).toEqual({ [w.secretary.userId]: 1, [w.adminId]: 1 });
  });

  it('paused and closed items are not swept; completion stops escalation', async () => {
    const paused = await makeComplianceItem(w.sid, { status: 'PAUSED' });
    const p = await makeOccurrence(paused, { dueDate: '2026-11-01', status: 'UPCOMING' });
    const active = await makeComplianceItem(w.sid);
    const done = await makeOccurrence(active, { dueDate: '2026-11-01', status: 'COMPLETED' });
    await sweep(w.sid);
    expect((await occOf(p.id)).status).toBe('UPCOMING');
    expect(await occOf(done.id)).toMatchObject({ status: 'COMPLETED', escalationLevel: 0 });
    expect(await sentTo(NOTIFY.complianceOverdue)).toEqual({});
  });

  it('BR-23-63 compliance:generate: missing occurrences up to 12 months, idempotent, completed rows untouched, SOURCE and PAUSED skipped', async () => {
    const yearly = await makeComplianceItem(w.sid, { anchorDate: '2027-01-31' });
    const src = await makeComplianceItem(w.sid, { source: { module: 'vendors', type: 'asset', id: 5 } });
    const paused = await makeComplianceItem(w.sid, { status: 'PAUSED' });
    await generate(w.sid);
    const rows = async (id: number) =>
      (await ComplianceOccurrence.findAll({ where: { itemId: id }, order: [['dueDate', 'ASC']] })).map(o => [
        o.dueDate,
        o.status,
      ]);
    expect(await rows(yearly.id)).toEqual([['2027-01-31', 'UPCOMING']]);
    expect(await rows(src.id)).toEqual([]);
    expect(await rows(paused.id)).toEqual([]);
    await generate(w.sid);
    expect(await rows(yearly.id)).toHaveLength(1);
    await ComplianceOccurrence.update(
      { status: 'COMPLETED', completedOn: '2027-01-20' },
      { where: { itemId: yearly.id } },
    );
    at('2027-02-15');
    await generate(w.sid);
    expect(await rows(yearly.id)).toEqual([
      ['2027-01-31', 'COMPLETED'],
      ['2028-01-31', 'UPCOMING'],
    ]);
  });

  it('9.1 plan gate and tenant scope: a STARTER society is skipped; a sweep of one society leaves the other alone', async () => {
    const starter = await docWorld('STARTER');
    const s = await makeComplianceItem(starter.sid);
    const so = await makeOccurrence(s, { dueDate: '2026-11-01', status: 'UPCOMING' });
    expect(await sweep(starter.sid)).toEqual([]);
    expect(await generate(starter.sid)).toEqual([]);
    expect((await occOf(so.id)).status).toBe('UPCOMING');
    const mine = await makeComplianceItem(w.sid);
    const mo = await makeOccurrence(mine, { dueDate: '2026-11-01', status: 'UPCOMING' });
    const all = await runDocumentsJob(JOBS.complianceSweep);
    expect(all).toContain(w.sid);
    expect(all).not.toContain(starter.sid);
    expect((await occOf(mo.id)).status).toBe('OVERDUE');
    expect((await occOf(so.id)).status).toBe('UPCOMING');
  }, 180_000);
});
