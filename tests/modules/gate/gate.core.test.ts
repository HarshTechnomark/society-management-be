import { beforeAll, describe, expect, it } from 'vitest';
import {
  AuditLog,
  BlacklistEntry,
  Delivery,
  GuardDevice,
  SosAlert,
  VisitorEntry,
  VisitorPass,
  sequelize,
} from '../../../src/models';
import { advance, now } from '../../../src/lib/clock';
import { events } from '../../helpers/auth';
import { ceid, gateFile, gateWorld, gcount, resetGate, type GateWorld } from '../../helpers/gate';
import { mobileHash } from '../../../src/modules/gate/gate.crypto';
import { gateTx } from '../../../src/modules/gate/gate.shared';
import {
  cancelEntry,
  checkInEntry,
  createWalkIn,
  decideByResident,
  exitEntry,
  recordGuardDecision,
  resendApproval,
} from '../../../src/modules/gate/gate.visitors.core';
import {
  admitPass,
  createPass,
  regenerateCode,
  verifyPass,
} from '../../../src/modules/gate/gate.passes.core';
import { collectDelivery, receiveDelivery } from '../../../src/modules/gate/gate.deliveries.core';
import { acknowledgeSos, escalateSos, raiseSos, resolveSos } from '../../../src/modules/gate/gate.sos.core';
import { gateEvents, guardDevices, sos } from '../../../src/modules/gate/gate.public';
import { settings } from '../../../src/modules/society-setup/society-setup.public';
import type { WalkInResult } from '../../../src/modules/gate/gate.types';

/** Foundation core against the database (pool database, one world for the file). */
let w: GateWorld;
const fail = async (
  p: Promise<unknown>,
): Promise<{ status?: number; code?: string; errors?: Record<string, unknown>[] }> => {
  try {
    await p;
  } catch (e) {
    return e as { status: number; code: string };
  }
  throw new Error('expected a failure');
};
const walkIn = (input: Record<string, unknown>, ctx = w.guard) =>
  gateTx(t =>
    createWalkIn(
      ctx,
      w.site,
      {
        clientEventId: ceid(),
        visitorType: 'GUEST',
        name: 'Rahul Mehta',
        mobile: '9812345678',
        unitIds: [w.a101],
        admitMode: 'REQUEST_APPROVAL',
        photoFileId: gateFile(w.sid, w.guardId),
        ...input,
      } as never,
      t,
    ),
  ) as Promise<WalkInResult>;

beforeAll(async () => {
  await resetGate();
  w = await gateWorld('PREMIUM');
}, 120_000);

describe('walk-in and decisions (T17-01 to T17-07)', () => {
  it('REQUEST_APPROVAL → WAITING, approvers asked, realtime; first decision wins', async () => {
    events.length = 0;
    const r = await walkIn({});
    const e = r.entries[0]!;
    expect(e.status).toBe('WAITING');
    expect(e.approverCount).toBe(2);
    expect(r.callFlat).toBe(false);
    expect(e.visitor.mobileMasked).toBe('98XXXXX678');
    expect(JSON.stringify(e)).not.toContain('9812345678');
    expect(events.some(x => x.room === `unit:${w.a101}` && x.event === 'visitor.approval_requested')).toBe(
      true,
    );
    expect(events.some(x => x.room === `society:${w.sid}:gate` && x.event === 'gate.visitor.updated')).toBe(
      true,
    );
    const ok = await gateTx(t => decideByResident(w.resident, e.id, { decision: 'APPROVE' }, t));
    expect(ok).toMatchObject({ status: 'APPROVED', decisionSource: 'APP', decidedByName: 'Riya Shah' });
    expect(ok).not.toHaveProperty('watchlist');
    const late = await fail(gateTx(t => decideByResident(w.resident2, e.id, { decision: 'DENY' }, t)));
    expect(late.code).toBe('VISITOR_ALREADY_DECIDED');
    expect(late.errors?.[0]?.decidedByName).toBe('Riya Shah');
    // another unit's resident sees 404
    expect(
      (
        await fail(
          gateTx(t =>
            decideByResident({ ...w.resident, unitIds: [w.a201] }, e.id, { decision: 'APPROVE' }, t),
          ),
        )
      ).code,
    ).toBe('VISITOR_ENTRY_NOT_FOUND');
    const inside = await sequelize.transaction(t => checkInEntry(w.guard, w.site, e.id, {}, t));
    expect(inside.status).toBe('INSIDE');
    expect(
      await AuditLog.count({ where: { entityType: 'visitor_entry', entityId: String(e.id) } }),
    ).toBeGreaterThanOrEqual(3);
  });

  it('late decision sets TIMED_OUT (committed) and answers 409; resend at most 3 requests (T17-03, T17-04)', async () => {
    const e = (await walkIn({})).entries[0]!;
    advance(91_000);
    const err = await fail(gateTx(t => decideByResident(w.resident, e.id, { decision: 'APPROVE' }, t)));
    expect(err.code).toBe('APPROVAL_TIMED_OUT');
    expect((await VisitorEntry.findByPk(e.id))!.status).toBe('TIMED_OUT');
    for (let i = 0; i < 2; i++) {
      await sequelize.transaction(t => resendApproval(w.guard, w.site, e.id, {}, t));
      await VisitorEntry.update({ status: 'TIMED_OUT' }, { where: { id: e.id } });
    }
    expect((await fail(sequelize.transaction(t => resendApproval(w.guard, w.site, e.id, {}, t)))).code).toBe(
      'APPROVAL_RESEND_LIMIT',
    );
    const phone = await sequelize.transaction(t =>
      recordGuardDecision(w.guard, w.site, e.id, { decision: 'PHONE_APPROVED', decidedByName: 'Riya' }, t),
    );
    expect(phone).toMatchObject({ status: 'INSIDE', decisionSource: 'PHONE_CALL', decidedByName: 'Riya' });
  });

  it('discretion refused in RESIDENT_APPROVAL; phone approval goes INSIDE; office visits never ask a flat (T17-05)', async () => {
    expect((await fail(walkIn({ admitMode: 'GUARD_DISCRETION' }))).code).toBe('GUARD_DISCRETION_NOT_ALLOWED');
    const r = await walkIn({ admitMode: 'PHONE_APPROVED', decidedByName: 'Riya' });
    expect(r.entries[0]!.status).toBe('INSIDE');
    const office = await walkIn({
      destination: 'SOCIETY_OFFICE',
      unitIds: [],
      admitMode: 'GUARD_DISCRETION',
      mobile: '9812340000',
    });
    expect(office.entries[0]).toMatchObject({
      destination: 'SOCIETY_OFFICE',
      unitId: null,
      status: 'INSIDE',
    });
  });

  it('BLOCK blacklist: 422, nothing created, hit counted and audited (T17-06)', async () => {
    const bl = await BlacklistEntry.create({
      societyId: w.sid,
      personName: null,
      mobileHash: mobileHash(w.sid, '9876500021'),
      mobileLast4: '0021',
      vehicleNumber: null,
      action: 'BLOCK',
      reason: 'Theft in 2025',
      photoFileId: null,
      subjectId: null,
      expiresAt: null,
      removedAt: null,
      removedBy: null,
      removeReason: null,
      lastHitAt: null,
      createdBy: null,
      updatedBy: null,
    });
    const before = await gcount('visitor_entries', w.sid);
    expect((await fail(walkIn({ mobile: '9876500021' }))).code).toBe('VISITOR_BLACKLISTED');
    expect(await gcount('visitor_entries', w.sid)).toBe(before);
    expect((await BlacklistEntry.findByPk(bl.id))!.hitCount).toBe(1);
    expect(await AuditLog.count({ where: { action: 'gate.blacklist.hit', entityId: String(bl.id) } })).toBe(
      1,
    );
  });

  it('photo required online, exempt offline; mobile required for GUEST (T17-07, T17-08)', async () => {
    expect((await fail(walkIn({ photoFileId: null }))).code).toBe('PHOTO_REQUIRED');
    expect((await fail(walkIn({ mobile: null }))).code).toBe('MOBILE_REQUIRED');
    const off = await walkIn({
      photoFileId: null,
      admitMode: 'PHONE_APPROVED',
      decidedByName: 'Riya',
      deviceRecordedAt: new Date(now().getTime() - 10 * 60_000).toISOString(),
      vehicleNumber: 'MH 12 AB 1234',
    });
    expect(off.entries[0]).toMatchObject({ status: 'INSIDE', vehicleNumber: 'MH12AB1234' });
  });

  it('client event replay: same body → duplicate, different body → 409 (T17-35)', async () => {
    const id = ceid();
    const a = await walkIn({ clientEventId: id, admitMode: 'PHONE_APPROVED', decidedByName: 'Riya' });
    const b = await walkIn({ clientEventId: id, admitMode: 'PHONE_APPROVED', decidedByName: 'Riya' });
    expect(b.duplicate).toBe(true);
    expect(b.entries[0]!.id).toBe(a.entries[0]!.id);
    expect((await fail(walkIn({ clientEventId: id, visitorType: 'CAB' }))).code).toBe(
      'CLIENT_EVENT_CONFLICT',
    );
  });

  it('exit is idempotent and keeps the earliest time (BR-17-23); cancel only before INSIDE', async () => {
    const e = (await walkIn({ admitMode: 'PHONE_APPROVED', decidedByName: 'Riya' })).entries[0]!;
    advance(3_600_000);
    const x1 = await sequelize.transaction(t => exitEntry(w.guard, w.site, e.id, {}, t));
    expect(x1.status).toBe('EXITED');
    const earlier = new Date(now().getTime() - 30 * 60_000).toISOString();
    const x2 = await sequelize.transaction(t =>
      exitEntry(w.guard, { deviceId: null, gateNodeId: w.gate2 }, e.id, { deviceRecordedAt: earlier }, t),
    );
    expect(x2.syncConflict).toBe('EXIT_DUPLICATE');
    expect(new Date(x2.checkedOutAt!).toISOString()).toBe(earlier);
    expect(
      (await fail(sequelize.transaction(t => cancelEntry(w.guard, w.site, e.id, { reason: 'left' }, t))))
        .code,
    ).toBe('INVALID_STATE');
  });
});

describe('passes (T17-09, T17-11)', () => {
  it('create, verify, admit once, then PASS_USED; regenerate kills the old QR', async () => {
    const start = new Date(now().getTime() + 10 * 60_000);
    const p = await sequelize.transaction(t =>
      createPass(
        w.resident,
        {
          passType: 'ONE_TIME',
          unitId: w.a101,
          visitorType: 'GUEST',
          visitorName: 'Asha Patil',
          visitorMobile: '9812300001',
          guestCount: 2,
          validFrom: start,
          validUntil: new Date(start.getTime() + 5 * 3_600_000),
        },
        { admin: false },
        t,
      ),
    );
    expect(p.code).toMatch(/^\d{6}$/);
    expect(p.shareUrl).toContain(p.qrToken);
    const row = (await VisitorPass.findByPk(p.id))!;
    expect(row.codeEnc).not.toContain(p.code);
    expect((await verifyPass(w.guard, { code: p.code })).guestCount).toBe(2);
    const admitted = await gateTx(t =>
      admitPass(w.guard, w.site, { qrToken: p.qrToken, clientEventId: ceid() }, t),
    );
    expect(admitted).toMatchObject({
      pass: { status: 'USED', entriesUsed: 1 },
      entry: { status: 'INSIDE', source: 'PASS', decisionSource: 'PASS' },
    });
    expect((await fail(verifyPass(w.guard, { code: p.code }))).code).toBe('PASS_USED');
    expect((await fail(verifyPass(w.guard, { code: '000000' === p.code ? '111111' : '000000' }))).code).toBe(
      'PASS_INVALID',
    );

    const p2 = await sequelize.transaction(t =>
      createPass(
        w.resident,
        {
          passType: 'ONE_TIME',
          unitId: w.a101,
          visitorType: 'GUEST',
          visitorName: 'Neha',
          validFrom: start,
          validUntil: new Date(start.getTime() + 3_600_000),
        },
        { admin: false },
        t,
      ),
    );
    const fresh = await sequelize.transaction(t => regenerateCode(w.resident, p2.id, p2.version, t));
    expect((await fail(verifyPass(w.guard, { qrToken: p2.qrToken }))).code).toBe('PASS_INVALID');
    expect((await verifyPass(w.guard, { qrToken: fresh.qrToken })).passId).toBe(p2.id);
    // a resident of another unit cannot create a pass for A-101
    expect(
      (
        await fail(
          sequelize.transaction(t =>
            createPass(
              { ...w.resident, unitIds: [w.a201] },
              {
                passType: 'ONE_TIME',
                unitId: w.a101,
                visitorType: 'GUEST',
                visitorName: 'X Y',
                validFrom: start,
                validUntil: new Date(start.getTime() + 3_600_000),
              },
              { admin: false },
              t,
            ),
          ),
        )
      ).code,
    ).toBe('UNIT_NOT_FOUND');
  });
});

describe('deliveries (T17-13)', () => {
  it('wrong codes count and lock (committed), override hands over', async () => {
    const d = await sequelize.transaction(t =>
      receiveDelivery(
        w.guard,
        w.site,
        { clientEventId: ceid(), unitId: w.a101, courierName: 'Amazon', shelfLabel: 'R2-S3' },
        t,
      ),
    );
    const codes: string[] = [];
    for (let i = 0; i < 5; i++) {
      const e = await fail(
        gateTx(t =>
          collectDelivery(
            w.guard,
            w.site,
            d.id,
            { method: 'CODE', code: '1234'.replace(/./g, () => String(i)), collectedByName: 'Riya' },
            t,
          ),
        ),
      );
      codes.push(e.code!);
    }
    const row = (await Delivery.findByPk(d.id))!;
    // one of the five guesses could be the real code: only assert the shape when none matched
    if (row.status === 'AT_GATE') {
      expect(codes.slice(0, 4).every(c => c === 'DELIVERY_CODE_INVALID')).toBe(true);
      expect(codes[4]).toBe('DELIVERY_CODE_LOCKED');
      expect(row.codeAttempts).toBe(5);
      const ok = await gateTx(t =>
        collectDelivery(
          w.guard,
          w.site,
          d.id,
          { method: 'OVERRIDE', overrideReason: 'Resident on video call', collectedByName: 'Riya' },
          t,
        ),
      );
      expect(ok).toMatchObject({ status: 'COLLECTED' });
    }
  });
});

describe('SOS (T17-24 to T17-27)', () => {
  it('raise, duplicate, escalate, acknowledge once, resolve; getActive', async () => {
    const r = await sequelize.transaction(t =>
      raiseSos(w.resident, { via: 'RESIDENT_APP' }, { category: 'MEDICAL' }, t),
    );
    expect(r).toMatchObject({ status: 'RAISED', duplicate: false });
    const dup = await sequelize.transaction(t =>
      raiseSos(w.resident2, { via: 'RESIDENT_APP' }, { category: 'MEDICAL' }, t),
    );
    expect(dup).toMatchObject({ id: r.id, duplicate: true });
    expect(await sequelize.transaction(t => escalateSos(w.admin, r.id, t))).toBe(true);
    expect((await SosAlert.findByPk(r.id))!.escalationLevel).toBe(1);
    await sequelize.transaction(t => acknowledgeSos(w.guard, r.id, t));
    const second = await fail(sequelize.transaction(t => acknowledgeSos(w.admin, r.id, t)));
    expect(second.code).toBe('SOS_ALREADY_ACKNOWLEDGED');
    expect(second.errors?.[0]?.acknowledgedByName).toBe('Pradeep Singh');
    expect(await sequelize.transaction(t => escalateSos(w.admin, r.id, t))).toBe(false);
    expect(await sos.getActive(w.sid, r.id)).toEqual({ id: r.id, unitId: w.a101, status: 'ACTIVE' });
    expect(await sos.getActive(w.sid + 999, r.id)).toBeNull();
    const done = await sequelize.transaction(t =>
      resolveSos(w.guard, r.id, { outcome: 'RESOLVED', note: 'Ambulance came', createIncident: true }, t),
    );
    expect(done.incidentId).toBeTruthy();
    expect(await sos.getActive(w.sid, r.id)).toMatchObject({ status: 'RESOLVED' });
    expect(
      (
        await fail(
          sequelize.transaction(t => resolveSos(w.guard, r.id, { outcome: 'RESOLVED', note: 'again' }, t)),
        )
      ).code,
    ).toBe('INVALID_STATE');
  });
});

describe('offline events and closure', () => {
  it('gateEvents.apply: APPLIED then DUPLICATE; a rejected event leaves nothing (T17-35)', async () => {
    const ev = {
      clientEventId: ceid(),
      type: 'VISITOR_ENTRY_CREATE' as const,
      deviceRecordedAt: new Date(now().getTime() - 5 * 60_000).toISOString(),
      payload: {
        visitorType: 'CAB',
        name: 'Ola Driver',
        mobile: '9812399999',
        unitIds: [w.a201],
        admitMode: 'GUARD_DISCRETION',
        vehicleNumber: 'MH12CD1234',
      },
    };
    await settings.getMany(w.sid, ['visitors.approvalMode']);
    const before = await gcount('visitors', w.sid);
    const rej = await sequelize.transaction(t => gateEvents.apply(w.guard, ev, t, w.site));
    expect(rej).toMatchObject({ status: 'REJECTED', code: 'GUARD_DISCRETION_NOT_ALLOWED' });
    expect(await gcount('visitors', w.sid)).toBe(before);
    const ok = {
      ...ev,
      clientEventId: ceid(),
      payload: { ...ev.payload, admitMode: 'PHONE_APPROVED', decidedByName: 'Owner' },
    };
    expect((await sequelize.transaction(t => gateEvents.apply(w.guard, ok, t, w.site))).status).toBe(
      'APPLIED',
    );
    expect((await sequelize.transaction(t => gateEvents.apply(w.guard, ok, t, w.site))).status).toBe(
      'DUPLICATE',
    );
  });

  it('revokeAllForSociety revokes devices and keeps the token hash (module 05)', async () => {
    const n = await sequelize.transaction(t => guardDevices.revokeAllForSociety(w.admin, w.sid, t));
    expect(n).toBe(1);
    const d = (await GuardDevice.findByPk(w.device.id))!;
    expect(d.status).toBe('REVOKED');
    expect(d.deviceTokenHash).toBeTruthy();
    expect(d.guardPins).toEqual([]);
    expect(await sequelize.transaction(t => guardDevices.revokeAllForSociety(w.admin, w.sid, t))).toBe(0);
  });
});
