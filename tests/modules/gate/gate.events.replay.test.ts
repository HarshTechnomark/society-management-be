import { beforeAll, describe, expect, it } from 'vitest';
import { VisitorEntry, sequelize } from '../../../src/models';
import { now } from '../../../src/lib/clock';
import { ceid, gateFile, gateWorld, resetGate, type GateWorld } from '../../helpers/gate';
import { gateEvents } from '../../../src/modules/gate/gate.public';
import { AUDIT } from '../../../src/modules/gate/gate.constants';
import { payloadHash } from '../../../src/modules/gate/gate.events';
import { actionReplayOf, gateTx } from '../../../src/modules/gate/gate.shared';
import { createWalkIn } from '../../../src/modules/gate/gate.visitors.core';
import type { WalkInResult } from '../../../src/modules/gate/gate.types';

/**
 * BR-17-57 for offline ACTIONS (8.12.3): two concurrent syncs of one event give APPLIED + DUPLICATE, a repeated clientEventId with another payload
 * is CLIENT_EVENT_CONFLICT, and the audit lookup is bounded by the 72-hour offline cutoff (BR-17-58).
 */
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

describe('payloadHash', () => {
  it('ignores key order and secret-like keys; differs for other data', () => {
    expect(payloadHash({ a: 1, b: { c: 2, d: 3 } })).toBe(payloadHash({ b: { d: 3, c: 2 }, a: 1 }));
    expect(payloadHash({ method: 'CODE', code: '1234' })).toBe(payloadHash({ method: 'CODE', code: '9999' }));
    expect(payloadHash({ decision: 'DENY' })).not.toBe(payloadHash({ decision: 'PHONE_APPROVED' }));
    expect(payloadHash(undefined)).toBe(payloadHash({}));
  });
});

describe('BR-17-57: offline action replays', () => {
  it('two concurrent syncs of the same decision: one APPLIED, the other DUPLICATE (not REJECTED INVALID_STATE)', async () => {
    const id = await waiting('Concurrent Sync');
    const ev = {
      clientEventId: ceid(),
      type: 'VISITOR_ENTRY_DECISION',
      deviceRecordedAt: ago(5),
      targetId: id,
      payload: { decision: 'PHONE_APPROVED', decidedByName: 'Riya Shah' },
    };
    let second: Promise<unknown> | undefined;
    const first = await sequelize.transaction(async t1 => {
      const r = await gateEvents.apply(w.guard, ev as never, t1, w.site);
      // the second sync starts while the first is uncommitted; a read first fixes its REPEATABLE READ snapshot (as module 27's batch would)
      second = sequelize.transaction(async t2 => {
        await VisitorEntry.count({ where: { societyId: w.sid }, transaction: t2 });
        return gateEvents.apply(w.guard, ev as never, t2, w.site);
      });
      await new Promise(res => setTimeout(res, 400));
      return r;
    });
    expect(first).toMatchObject({ status: 'APPLIED', entityId: id });
    expect(await second).toMatchObject({ status: 'DUPLICATE', entityType: 'visitor_entry', entityId: id });
    expect((await VisitorEntry.findByPk(id))!.status).toBe('INSIDE');

    // a plain race of two syncs of one event
    const race = { ...ev, clientEventId: ceid(), targetId: await waiting('Race') };
    const both = await Promise.all([apply(race), apply(race)]);
    expect(both.map(r => r.status).sort()).toEqual(['APPLIED', 'DUPLICATE']);
  });

  it('the same clientEventId with another payload (DENY, then PHONE_APPROVED) is CLIENT_EVENT_CONFLICT; the same payload is DUPLICATE', async () => {
    const id = await waiting('Payload Conflict');
    const deny = {
      clientEventId: ceid(),
      type: 'VISITOR_ENTRY_DECISION',
      deviceRecordedAt: ago(5),
      targetId: id,
      payload: { decision: 'DENY', decisionNote: 'Not expected' },
    };
    expect(await apply(deny)).toMatchObject({ status: 'APPLIED', entityId: id });
    expect(await apply(deny)).toMatchObject({ status: 'DUPLICATE', entityId: id });
    expect(
      await apply({ ...deny, payload: { decision: 'PHONE_APPROVED', decidedByName: 'Riya Shah' } }),
    ).toMatchObject({ status: 'REJECTED', code: 'CLIENT_EVENT_CONFLICT' });
    expect(
      await apply({ ...deny, payload: { decision: 'DENY', decisionNote: 'Other reason' } }),
    ).toMatchObject({
      status: 'REJECTED',
      code: 'CLIENT_EVENT_CONFLICT',
    });
    expect((await VisitorEntry.findByPk(id))!.status).toBe('DENIED');
  });

  it('the replay lookup is bounded by createdAt (the 72-hour offline cutoff plus a margin)', async () => {
    const id = await waiting('Bounded Lookup');
    const ev = {
      clientEventId: ceid(),
      type: 'VISITOR_ENTRY_CANCEL',
      deviceRecordedAt: ago(2),
      targetId: id,
      payload: { reason: 'Visitor left' },
    };
    expect(await apply(ev)).toMatchObject({ status: 'APPLIED' });
    const past = new Date(now().getTime() - 3_600_000);
    const future = new Date(now().getTime() + 3_600_000);
    expect(await actionReplayOf(w.sid, AUDIT.entryCancelled, ev.clientEventId, past)).toMatchObject({
      entityId: id,
      payloadHash: payloadHash(ev.payload),
    });
    expect(await actionReplayOf(w.sid, AUDIT.entryCancelled, ev.clientEventId, future)).toBeNull();
  });
});
