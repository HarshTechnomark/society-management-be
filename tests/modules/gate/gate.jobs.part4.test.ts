import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AuditLog,
  BlacklistEntry,
  Delivery,
  KeyRegisterEntry,
  Society,
  Visitor,
  VisitorEntry,
  VisitorPass,
  closeDb,
  sequelize,
} from '../../../src/models';
import { now } from '../../../src/lib/clock';
import { drainQueues } from '../../../src/lib/queue';
import { gatePortCalls } from '../../../src/modules/gate/gate.ports';
import { gateTx } from '../../../src/modules/gate/gate.shared';
import { checkInEntry, createWalkIn, decideByResident } from '../../../src/modules/gate/gate.visitors.core';
import { createPass } from '../../../src/modules/gate/gate.passes.core';
import { receiveDelivery } from '../../../src/modules/gate/gate.deliveries.core';
import { issueKeyTx } from '../../../src/modules/gate/gate.keys.service';
import {
  runApprovedNotArrived,
  runAutoExit,
  runConflictDigest,
  runDeliveryReminders,
  runKeyOverdue,
  runOverstayCheck,
  runPassExpiry,
  runRetentionPurge,
} from '../../../src/modules/gate/gate.jobs.part4';
import { ceid, gateFile, gateWorld, gcount, resetGate, type GateWorld } from '../../helpers/gate';
import type { WalkInResult } from '../../../src/modules/gate/gate.types';

/** Part 17.4 jobs of 9.1 (each `run…` takes the time): BR-17-22, 25, 26, 36, 56, 60 (T17-36), pass and blacklist expiry, the conflict digest, BR-05-14. */
let w: GateWorld;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
let t0: number;

afterAll(async () => {
  await drainQueues();
  await closeDb();
}, 120_000);
beforeAll(async () => {
  await resetGate();
  w = await gateWorld('PREMIUM');
  t0 = now().getTime();
}, 180_000);

let seq = 0;
const walkIn = async (o: Record<string, unknown> = {}) => {
  seq += 1;
  const r = (await gateTx(t =>
    createWalkIn(
      w.guard,
      w.site,
      {
        clientEventId: ceid(),
        visitorType: 'GUEST',
        name: `Guest Number ${seq}`,
        mobile: `98123400${String(seq).padStart(2, '0')}`,
        unitIds: [w.a101],
        admitMode: 'REQUEST_APPROVAL',
        photoFileId: gateFile(w.sid, w.guardId),
        ...o,
      } as never,
      t,
    ),
  )) as WalkInResult;
  return r.entries[0]!.id;
};
const approve = (id: number) => gateTx(t => decideByResident(w.resident, id, { decision: 'APPROVE' }, t));
const inside = async () => {
  const id = await walkIn();
  await approve(id);
  await sequelize.transaction(t => checkInEntry(w.guard, w.site, id, {}, t));
  return id;
};
const at = (ms: number) => new Date(t0 + ms);

describe('visitor jobs', () => {
  it('approved-not-arrived: APPROVED for more than 60 minutes → CANCELLED "Did not arrive"; a second run does nothing (BR-17-22)', async () => {
    const id = await walkIn();
    await approve(id);
    expect(await runApprovedNotArrived(at(59 * MIN))).toBe(0);
    expect(await runApprovedNotArrived(at(61 * MIN))).toBe(1);
    const e = (await VisitorEntry.findByPk(id))!;
    expect([e.status, e.decisionNote]).toEqual(['CANCELLED', 'Did not arrive']);
    expect(await runApprovedNotArrived(at(61 * MIN))).toBe(0);
  });
  it('overstay-check (Premium): one alert after 720 minutes for a guest; auto-exit after 24 hours with one summary audit row', async () => {
    const id = await inside();
    expect(await runOverstayCheck(at(11 * HOUR))).toBe(0);
    expect(await runOverstayCheck(at(13 * HOUR))).toBe(1);
    expect((await VisitorEntry.findByPk(id))!.overstayAlertedAt).not.toBeNull();
    expect(await runOverstayCheck(at(14 * HOUR))).toBe(0);
    const id2 = await inside();
    expect(await runAutoExit(at(23 * HOUR))).toBe(0);
    expect(await runAutoExit(at(25 * HOUR))).toBe(2);
    for (const x of [id, id2]) expect((await VisitorEntry.findByPk(x))!.status).toBe('AUTO_EXITED');
    expect(await AuditLog.count({ where: { action: 'gate.visitor_entry.auto_exited' } })).toBe(1);
    expect(await runAutoExit(at(26 * HOUR))).toBe(0);
  });
  it('conflict-digest: entries with a syncConflict in the last 24 hours → one gate.sync_conflicts per society', async () => {
    expect(await runConflictDigest(at(0))).toBe(0);
    const id = await walkIn();
    await VisitorEntry.update({ syncConflict: 'CLOCK_SKEW' } as never, { where: { id } });
    expect(await runConflictDigest(now())).toBe(1);
  });
});

describe('passes, blacklist, deliveries, keys', () => {
  it('pass-expiry: an ACTIVE one-time pass after validUntil + grace → EXPIRED; a blacklist entry past expiresAt → REMOVED (EXPIRED)', async () => {
    const start = new Date(t0 + 10 * MIN);
    const p = await sequelize.transaction(t =>
      createPass(
        w.resident,
        {
          passType: 'ONE_TIME',
          unitId: w.a101,
          visitorType: 'GUEST',
          visitorName: 'Asha Patil',
          validFrom: start,
          validUntil: new Date(start.getTime() + HOUR),
        },
        { admin: false },
        t,
      ),
    );
    const bl = await BlacklistEntry.create({
      societyId: w.sid,
      personName: 'Bad Person',
      mobileHash: null,
      mobileLast4: null,
      vehicleNumber: null,
      action: 'WATCH',
      reason: 'Seen near the gate',
      photoFileId: null,
      subjectId: null,
      expiresAt: new Date(t0 + 2 * HOUR),
      removedAt: null,
      removedBy: null,
      removeReason: null,
      lastHitAt: null,
      createdBy: null,
      updatedBy: null,
    } as never);
    expect(await runPassExpiry(at(10 * MIN + HOUR + 5 * MIN))).toEqual({ passes: 0, blacklist: 0 }); // inside the 15 minute grace
    expect(await runPassExpiry(at(3 * HOUR))).toEqual({ passes: 1, blacklist: 1 });
    expect((await VisitorPass.findByPk(p.id))!.status).toBe('EXPIRED');
    const b = (await BlacklistEntry.findByPk(bl.id))!;
    expect([b.status, b.removeReason]).toEqual(['REMOVED', 'EXPIRED']);
    expect(await AuditLog.count({ where: { action: 'gate.visitor_pass.expired' } })).toBe(1);
    expect(await runPassExpiry(at(4 * HOUR))).toEqual({ passes: 0, blacklist: 0 });
  });
  it('delivery-reminders: a reminder after 24 hours, the aged alert after 7 days (BR-17-36)', async () => {
    const d = await sequelize.transaction(t =>
      receiveDelivery(
        w.guard,
        w.site,
        { clientEventId: ceid(), unitId: w.a101, courierName: 'Amazon', shelfLabel: 'R1' },
        t,
      ),
    );
    expect(await runDeliveryReminders(at(23 * HOUR))).toEqual({ reminded: 0, aged: 0 });
    expect((await runDeliveryReminders(at(25 * HOUR))).reminded).toBe(1);
    expect((await Delivery.findByPk(d.id))!.remindersSent).toBe(1);
    expect((await runDeliveryReminders(at(25 * HOUR + MIN))).reminded).toBe(0);
    expect((await runDeliveryReminders(at(8 * DAY))).aged).toBe(1);
    expect((await Delivery.findByPk(d.id))!.agedAlertedAt).not.toBeNull();
    expect((await runDeliveryReminders(at(8 * DAY + HOUR))).aged).toBe(0);
  });
  it('key-overdue: one alert (overdueAlertedAt); a suspended society is skipped (tag normal, BR-05-14)', async () => {
    const k = await issueKeyTx(w.guard, w.site, {
      keyLabel: 'Terrace door',
      keyTag: 'T-12',
      issuedToType: 'VENDOR',
      issuedToName: 'Sharma Plumbing',
      issuedToMobile: '9876543210',
      purpose: 'Tank cleaning',
      dueBackAt: new Date(t0 + HOUR).toISOString(),
      clientEventId: ceid(),
    });
    expect(await runKeyOverdue(at(59 * MIN))).toBe(0);
    await Society.update({ status: 'SUSPENDED', suspensionCause: 'MANUAL' } as never, {
      where: { id: w.sid },
    });
    expect(await runKeyOverdue(at(2 * HOUR))).toBe(0);
    await Society.update({ status: 'ACTIVE', suspensionCause: null } as never, { where: { id: w.sid } });
    expect(await runKeyOverdue(at(2 * HOUR))).toBe(1);
    expect((await KeyRegisterEntry.findByPk(k.id))!.overdueAlertedAt).not.toBeNull();
    expect(await runKeyOverdue(at(3 * HOUR))).toBe(0);
  });
});

describe('retention-purge (BR-17-60, T17-36)', () => {
  it('photo 31 days old deleted and NULLed; visitor last seen 91 days ago anonymised; counts intact; returned key mobile cleared', async () => {
    const id = await walkIn({ name: 'Old Visitor', mobile: '9812399999' });
    const e = (await VisitorEntry.findByPk(id))!;
    const fileId = e.photoFileId!;
    const old = new Date(t0 - 31 * DAY);
    await sequelize.query('UPDATE visitor_entries SET createdAt = ? WHERE id = ?', {
      replacements: [old, id],
    });
    await sequelize.query('UPDATE visitors SET lastVisitAt = ? WHERE id = ?', {
      replacements: [new Date(t0 - 91 * DAY), e.visitorId],
    });
    const k = await KeyRegisterEntry.findOne({ where: { societyId: w.sid, keyTag: 'T-12' } });
    await sequelize.query(
      "UPDATE key_register_entries SET status = 'RETURNED', returnedAt = ?, issuedAt = ? WHERE id = ?",
      {
        replacements: [new Date(t0 - 91 * DAY), new Date(t0 - 92 * DAY), k!.id],
      },
    );
    const entries = await gcount('visitor_entries', w.sid);
    gatePortCalls.length = 0;
    const r = await runRetentionPurge(at(0));
    expect(r).toMatchObject({ entryPhotos: 1, visitorsAnonymised: 1, keyMobiles: 1 });
    expect(
      gatePortCalls
        .filter(c => c.fn === 'files.deleteForRetention')
        .map(c => (c.input as { fileId: number }).fileId),
    ).toEqual([fileId]);
    expect((await VisitorEntry.findByPk(id))!.photoFileId).toBeNull();
    const v = (await Visitor.findByPk(e.visitorId))!;
    expect([v.name, v.mobile, v.mobileHash]).toEqual(['Anonymised visitor', null, null]);
    expect(v.anonymisedAt).not.toBeNull();
    expect(await gcount('visitor_entries', w.sid)).toBe(entries);
    expect((await KeyRegisterEntry.findByPk(k!.id))!.issuedToMobile).toBeNull();
    expect(await AuditLog.count({ where: { action: 'gate.visitor.anonymised' } })).toBe(1);
    expect(await runRetentionPurge(at(0))).toMatchObject({
      entryPhotos: 0,
      visitorsAnonymised: 0,
      keyMobiles: 0,
    });
  });
});
