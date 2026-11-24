import { beforeAll, describe, expect, it } from 'vitest';
import { VisitorEntry, VisitorPass, sequelize } from '../../../src/models';
import { now } from '../../../src/lib/clock';
import { ceid, gateFile, gateWorld, resetGate, type GateWorld } from '../../helpers/gate';
import { gateEvents } from '../../../src/modules/gate/gate.public';
import { gateTx } from '../../../src/modules/gate/gate.shared';
import { createPass } from '../../../src/modules/gate/gate.passes.core';
import { createWalkIn } from '../../../src/modules/gate/gate.visitors.core';
import { gateVisitorSchemas } from '../../../src/modules/gate/gate.gatevisitors.validation';
import type { WalkInResult } from '../../../src/modules/gate/gate.types';

/** Part 17.2: the 8.12.3 visitor and pass handlers of `gate.gatevisitors.events.ts` (decision, check-in, cancel, pass admit) and the exported schemas. */
let w: GateWorld;
const ago = (min: number) => new Date(now().getTime() - min * 60_000).toISOString();
const apply = (ev: Record<string, unknown>) =>
  sequelize.transaction(t => gateEvents.apply(w.guard, ev as never, t, w.site));

const waiting = async (name: string): Promise<number> => {
  const r = (await gateTx(t =>
    createWalkIn(
      w.guard,
      w.site,
      {
        clientEventId: ceid(),
        visitorType: 'GUEST',
        name,
        mobile: '9812344444',
        unitIds: [w.a101],
        admitMode: 'REQUEST_APPROVAL',
        photoFileId: gateFile(w.sid, w.guardId),
      },
      t,
    ),
  )) as WalkInResult;
  return r.entries[0]!.id;
};

beforeAll(async () => {
  await resetGate();
  w = await gateWorld('PREMIUM');
}, 180_000);

describe('gateVisitorSchemas (exported for 8.12.3)', () => {
  it('carries every gate visitor body schema; they are strict', () => {
    for (const k of ['walkIn', 'decision', 'cancel', 'checkIn', 'exit', 'resend', 'photo', 'verify', 'admit'])
      expect(gateVisitorSchemas).toHaveProperty(k);
    expect(gateVisitorSchemas.exit.safeParse({ extra: 1 }).success).toBe(false);
    expect(gateVisitorSchemas.verify.safeParse({}).success).toBe(false);
    expect(gateVisitorSchemas.verify.safeParse({ code: '123456' }).success).toBe(true);
  });
});

describe('8.12.3 visitor and pass events (17.2 handlers)', () => {
  it('VISITOR_ENTRY_DECISION: a DENY without a note is REJECTED VALIDATION_FAILED; PHONE_APPROVED is APPLIED → INSIDE', async () => {
    const id = await waiting('Offline Decision');
    const bad = await apply({
      clientEventId: ceid(),
      type: 'VISITOR_ENTRY_DECISION',
      deviceRecordedAt: ago(5),
      targetId: id,
      payload: { decision: 'DENY' },
    });
    expect(bad).toMatchObject({ status: 'REJECTED', code: 'VALIDATION_FAILED' });
    const ok = await apply({
      clientEventId: ceid(),
      type: 'VISITOR_ENTRY_DECISION',
      deviceRecordedAt: ago(5),
      targetId: id,
      payload: { decision: 'PHONE_APPROVED', decidedByName: 'Riya Shah' },
    });
    expect(ok).toMatchObject({ status: 'APPLIED', entityType: 'visitor_entry', entityId: id });
    expect((await VisitorEntry.findByPk(id))!.status).toBe('INSIDE');
  });

  it('VISITOR_ENTRY_CANCEL applied; an unknown target is REJECTED VISITOR_ENTRY_NOT_FOUND; CHECK_IN on a WAITING entry is INVALID_STATE', async () => {
    const id = await waiting('Offline Cancel');
    const ci = await apply({
      clientEventId: ceid(),
      type: 'VISITOR_ENTRY_CHECK_IN',
      deviceRecordedAt: ago(4),
      targetId: id,
      payload: {},
    });
    expect(ci).toMatchObject({ status: 'REJECTED', code: 'INVALID_STATE' });
    const c = await apply({
      clientEventId: ceid(),
      type: 'VISITOR_ENTRY_CANCEL',
      deviceRecordedAt: ago(3),
      targetId: id,
      payload: { reason: 'Visitor left' },
    });
    expect(c).toMatchObject({ status: 'APPLIED', entityId: id });
    expect((await VisitorEntry.findByPk(id))!.status).toBe('CANCELLED');
    const missing = await apply({
      clientEventId: ceid(),
      type: 'VISITOR_ENTRY_CANCEL',
      deviceRecordedAt: ago(3),
      targetClientEventId: ceid(),
      payload: { reason: 'Visitor left' },
    });
    expect(missing).toMatchObject({ status: 'REJECTED', code: 'VISITOR_ENTRY_NOT_FOUND' });
  });

  it('PASS_ADMIT by code: APPLIED with an INSIDE entry, then DUPLICATE; the pass is USED', async () => {
    const p = await gateTx(t =>
      createPass(
        w.resident,
        {
          passType: 'ONE_TIME',
          unitId: w.a101,
          visitorType: 'GUEST',
          visitorName: 'Offline Pass',
          visitorMobile: '9812355555',
          validFrom: now(),
          validUntil: new Date(now().getTime() + 3_600_000),
        },
        { admin: false },
        t,
      ),
    );
    const ev = {
      clientEventId: ceid(),
      type: 'PASS_ADMIT',
      deviceRecordedAt: now().toISOString(),
      payload: { code: p.code },
    };
    const a = await apply(ev);
    expect(a).toMatchObject({ status: 'APPLIED', entityType: 'visitor_entry' });
    expect((await VisitorEntry.findByPk(a.entityId!))!).toMatchObject({ status: 'INSIDE', source: 'PASS' });
    expect((await VisitorPass.findByPk(p.id))!.status).toBe('USED');
    expect(await apply(ev)).toMatchObject({ status: 'DUPLICATE', entityId: a.entityId });
    const both = await apply({ ...ev, clientEventId: ceid(), payload: { code: p.code, qrToken: p.qrToken } });
    expect(both).toMatchObject({ status: 'REJECTED', code: 'VALIDATION_FAILED' });
  });
});
