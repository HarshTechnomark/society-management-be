import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Unit, User, Visitor, VisitorEntry, closeDb } from '../../../src/models';
import { ceid, gateFile, gateWorld, householdDeny, resetGate, type GateWorld } from '../../helpers/gate';
import { makeBuilding, makeUnit } from '../../helpers/society-setup';
import { as, login } from '../../helpers/access';
import { gateTx } from '../../../src/modules/gate/gate.shared';
import { createWalkIn } from '../../../src/modules/gate/gate.visitors.core';
import { receiveDelivery } from '../../../src/modules/gate/gate.deliveries.core';
import {
  gateReports,
  gateStats,
  ReadTimeoutError,
  visitorEntries,
} from '../../../src/modules/gate/gate.public';
import { systemCtx } from '../../../src/types/context';
import type { WalkInResult } from '../../../src/modules/gate/gate.types';

/** Part 17.3 module 24 readers (T17-40, `gateStats.daily`) and module 16 `decideFromChannel`. */
let w: GateWorld;
let b101: number;

afterAll(closeDb);
beforeAll(async () => {
  await resetGate();
  w = await gateWorld('PREMIUM');
  const admin = (await User.findByPk(w.adminId))!;
  const c = as(
    await login({
      id: admin.id!,
      mobile: admin.mobile!,
      email: admin.email,
      totpSecret: null,
      recoveryCodes: [],
    }),
  );
  const b = await makeBuilding(c, { code: 'B' });
  b101 = (await makeUnit(c, b.id, '101', 1)).id;
}, 180_000);

const walkIn = async (unitId: number, name: string, mobile: string, type = 'GUEST') =>
  (
    (await gateTx(t =>
      createWalkIn(
        w.guard,
        w.site,
        {
          clientEventId: ceid(),
          visitorType: type as 'GUEST',
          name,
          mobile,
          unitIds: [unitId],
          admitMode: 'REQUEST_APPROVAL',
          photoFileId: gateFile(w.sid, w.guardId),
        },
        t,
      ),
    )) as WalkInResult
  ).entries[0]!;
const q = (o: Record<string, unknown> = {}) => ({
  page: 1,
  limit: 50,
  sortBy: 'date',
  sortDir: 'desc' as const,
  ...o,
});
const opts = { deadlineMs: 10_000 };

describe('gateReports.visitorLog (T17-40)', () => {
  it('masked by default, unmasked on request, limit 1000 / 1001, building filter, sort, totals, deadline', async () => {
    const a = await walkIn(w.a101, 'Asha Patil', '9812300001');
    const b = await walkIn(b101, 'Bhavesh Rao', '9812300002', 'CAB');
    const r = await gateReports.visitorLog(w.sid, q(), opts);
    expect(r.total).toBe(2);
    expect(r.totals?.byType).toMatchObject({ GUEST: 1, CAB: 1, DELIVERY: 0 });
    const ra = r.rows.find(x => x.entryId === a.id)!;
    expect(ra).toMatchObject({
      visitorName: 'Asha Patil',
      mobile: '98XXXXX001',
      unitLabel: 'A-101',
      gate: 'Main Gate',
      date: '2026-11-01',
      status: 'WAITING',
    });
    expect((await gateReports.visitorLog(w.sid, q({ piiClass: 'masked' }), opts)).rows[0]!.mobile).toMatch(
      /XXXXX/,
    );
    expect(
      (await gateReports.visitorLog(w.sid, q({ piiClass: 'unmasked' }), opts)).rows.map(x => x.mobile).sort(),
    ).toEqual(['9812300001', '9812300002']);
    expect((await gateReports.visitorLog(w.sid, q({ limit: 1000 }), opts)).rows.length).toBe(2);
    await expect(gateReports.visitorLog(w.sid, q({ limit: 1001 }), opts)).rejects.toMatchObject({
      status: 400,
      code: 'VALIDATION_FAILED',
    });
    await expect(gateReports.visitorLog(w.sid, q({ sortBy: 'mobile' }), opts)).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
    const unitA = (await VisitorEntry.findByPk(a.id))!.unitId!;
    const bA = (await Unit.findByPk(unitA))!.buildingId;
    const onlyA = await gateReports.visitorLog(w.sid, q({ buildingIds: [bA] }), opts);
    expect(onlyA.rows.map(x => x.entryId)).toEqual([a.id]);
    expect(
      (await gateReports.visitorLog(w.sid, q({ sortBy: 'visitorName', sortDir: 'asc' }), opts)).rows.map(
        x => x.visitorName,
      ),
    ).toEqual(['Asha Patil', 'Bhavesh Rao']);
    expect(
      (await gateReports.visitorLog(w.sid, q({ visitorType: 'CAB' }), opts)).rows.map(x => x.entryId),
    ).toEqual([b.id]);
    expect(
      (await gateReports.visitorLog(w.sid, q({ from: '2026-10-01', to: '2026-10-31' }), opts)).total,
    ).toBe(0);
    // anonymised visitors
    await Visitor.update(
      { name: 'Anonymised visitor', anonymisedAt: new Date() },
      { where: { id: b.visitor.id } },
    );
    const anon = (await gateReports.visitorLog(w.sid, q({ piiClass: 'unmasked' }), opts)).rows.find(
      x => x.entryId === b.id,
    )!;
    expect(anon).toMatchObject({ visitorName: 'Anonymised visitor', mobile: null });
    // another society sees nothing; an expired deadline throws before any query
    expect((await gateReports.visitorLog(w.sid + 100000, q(), opts)).total).toBe(0);
    await expect(gateReports.visitorLog(w.sid, q(), { deadlineMs: 0 })).rejects.toBeInstanceOf(
      ReadTimeoutError,
    );
  });
});

describe('gateStats.daily', () => {
  it('one row per date with entries by type, parcels, SOS, incidents and patrol', async () => {
    await gateTx(t =>
      receiveDelivery(w.guard, w.site, { clientEventId: ceid(), unitId: w.a101, courierName: 'Amazon' }, t),
    );
    const rows = await gateStats.daily(w.sid, '2026-10-31', '2026-11-02');
    expect(rows.map(r => r.date)).toEqual(['2026-10-31', '2026-11-01', '2026-11-02']);
    expect(rows[1]).toMatchObject({ entries: 2, deliveries: 1, sos: 0, incidents: 0, patrolScanPct: null });
    expect(rows[1]!.byType).toMatchObject({ GUEST: 1, CAB: 1 });
    expect(rows[0]!.entries).toBe(0);
    await expect(gateStats.daily(w.sid, '2026-11-02', '2026-11-01')).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
  });
});

describe('visitorEntries.decideFromChannel (WhatsApp reply)', () => {
  it('approver with the permission applies; others are rejected with codes, never thrown', async () => {
    const e = await walkIn(w.a101, 'Chirag', '9812300011');
    const input = {
      societyId: w.sid,
      entryId: e.id,
      decision: 'APPROVE' as const,
      channel: 'WHATSAPP' as const,
    };
    expect(await visitorEntries.decideFromChannel(systemCtx('t'), { ...input, userId: w.guardId })).toEqual({
      status: 'REJECTED',
      code: 'VISITOR_ENTRY_NOT_FOUND',
    });
    expect(
      await visitorEntries.decideFromChannel(systemCtx('t'), {
        ...input,
        entryId: 99_999_999,
        userId: w.residentId,
      }),
    ).toMatchObject({ status: 'REJECTED', code: 'VISITOR_ENTRY_NOT_FOUND' });
    await householdDeny(w, w.resident2Id, ['resident.visitors.approve']);
    expect(
      await visitorEntries.decideFromChannel(systemCtx('t'), { ...input, userId: w.resident2Id }),
    ).toEqual({
      status: 'REJECTED',
      code: 'PERMISSION_DENIED',
    });
    const ok = await visitorEntries.decideFromChannel(systemCtx('t'), { ...input, userId: w.residentId });
    expect(ok).toMatchObject({ status: 'APPLIED' });
    const row = (await VisitorEntry.findByPk(e.id))!;
    expect(row).toMatchObject({
      status: 'APPROVED',
      decisionSource: 'WHATSAPP',
      decidedByUserId: w.residentId,
    });
    expect(
      await visitorEntries.decideFromChannel(systemCtx('t'), {
        ...input,
        decision: 'DENY',
        userId: w.residentId,
      }),
    ).toEqual({ status: 'REJECTED', code: 'VISITOR_ALREADY_DECIDED' });
  });
});
