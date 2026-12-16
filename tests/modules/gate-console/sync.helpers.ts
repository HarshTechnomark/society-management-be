import { GuardDevice, NotificationTemplate, OfflineSyncBatch } from '../../../src/models';
import type { SyncResultSummaryItem } from '../../../src/models/offline-sync-batch.model';
import { addMs, now } from '../../../src/lib/clock';
import { setKv } from '../../../src/lib/kv';
import { registerGateConsole } from '../../../src/modules/gate-console/gate-console.register';
import { NOTIFY } from '../../../src/modules/gate-console/gate-console.constants';
import { dropTemplateCache } from '../../../src/modules/communication/communication.templates';
import { ceid, gateClient, gateWorld, resetGate, type GateWorld } from '../../helpers/gate';

/** Shared fixtures of the module 27.1 tests (`tests/modules/gate-console/`). Clock: 2026-11-01 10:00 IST (`resetGate`). */

export async function syncWorld(plan: 'STARTER' | 'STANDARD' | 'PREMIUM' = 'STANDARD') {
  await resetGate();
  registerGateConsole();
  // a pool database may hold `gate.sync_*` rows rewritten to the module 16 placeholder by another file's `syncTemplates()` (run without
  // module 27 registered); dropping them lets the lazy path re-create them from the module 27 definitions
  await NotificationTemplate.destroy({ where: { templateKey: Object.values(NOTIFY) } });
  dropTemplateCache();
  setKv(undefined);
  const w = await gateWorld(plan);
  const gate = await gateClient(w, w.guardId, 'GATE', { device: true });
  return { w, gate };
}

let batchSeq = 0;
/** A fresh lowercase UUID v4 for `clientBatchId`. */
export const bid = (): string => {
  batchSeq += 1;
  return `11111111-1111-4111-8111-${String(batchSeq).padStart(12, '0')}`;
};
export const ago = (min: number): string => addMs(now(), -min * 60_000).toISOString();

export type Ev = Record<string, unknown>;
/** The batch envelope of spec 8.3; `seq` is numbered from 101 unless the event carries one. */
export const envelope = (events: Ev[], o: Record<string, unknown> = {}) => ({
  clientBatchId: bid(),
  schemaVersion: 1,
  appVersion: '1.4.0',
  deviceSentAt: now().toISOString(),
  clockOffsetMs: -4200,
  events: events.map((e, i) => ({ seq: 101 + i, ...e }) as Ev & { seq: number }),
  ...o,
});

let mob = 0;
/** An offline walk-in admitted on a phone approval (8.9 VISITOR_ENTRY_CREATE). */
export const walkIn = (w: GateWorld, o: Ev = {}, payload: Ev = {}): Ev => {
  mob += 1;
  return {
    clientEventId: ceid(),
    type: 'VISITOR_ENTRY_CREATE',
    deviceRecordedAt: ago(30),
    payload: {
      visitorType: 'GUEST',
      name: 'Rakesh Kumar',
      mobile: `98123${String(mob).padStart(5, '0')}`,
      unitIds: [w.a101],
      admitMode: 'PHONE_APPROVED',
      decidedByName: 'Riya Shah',
      ...payload,
    },
    ...o,
  };
};
export const exitOf = (target: { targetClientEventId?: string; targetId?: number }, o: Ev = {}): Ev => ({
  clientEventId: ceid(),
  type: 'VISITOR_ENTRY_EXIT',
  deviceRecordedAt: ago(10),
  payload: {},
  ...target,
  ...o,
});
export const parcel = (w: GateWorld, o: Ev = {}): Ev => ({
  clientEventId: ceid(),
  type: 'DELIVERY_RECEIVE',
  deviceRecordedAt: ago(20),
  payload: { unitId: w.a101, courierName: 'Amazon' },
  ...o,
});

/** A stored batch row (for the list, jobs and export tests). */
export async function batchRow(
  w: { sid: number; device: GuardDevice; guardId: number },
  o: Partial<{
    status: 'PROCESSING' | 'COMPLETED' | 'PARTIAL' | 'FAILED';
    receivedAt: Date;
    processingStartedAt: Date;
    eventCount: number;
    rejectedCount: number;
    conflictCount: number;
    deviceId: number;
    societyId: number;
    clientBatchId: string;
    requestHash: string;
    summary: SyncResultSummaryItem[];
  }> = {},
): Promise<OfflineSyncBatch> {
  const status = o.status ?? 'COMPLETED';
  const eventCount = o.eventCount ?? 3;
  const rejected = o.rejectedCount ?? (status === 'PARTIAL' ? 1 : status === 'FAILED' ? eventCount : 0);
  const conflict = o.conflictCount ?? 0;
  const received = o.receivedAt ?? now();
  const done = status !== 'PROCESSING';
  return OfflineSyncBatch.create({
    societyId: o.societyId ?? w.sid,
    deviceId: o.deviceId ?? w.device.id,
    clientBatchId: o.clientBatchId ?? bid(),
    requestHash: o.requestHash ?? 'a'.repeat(64),
    status,
    attemptCount: 1,
    schemaVersion: 1,
    appVersion: '1.4.0',
    recoveredFromQuarantine: false,
    eventCount,
    appliedCount: done && status !== 'FAILED' ? eventCount - rejected - conflict : 0,
    duplicateCount: 0,
    conflictCount: done ? conflict : 0,
    rejectedCount: done ? rejected : 0,
    firstSeq: 1,
    lastSeq: eventCount,
    oldestEventAt: addMs(received, -3_600_000),
    newestEventAt: addMs(received, -60_000),
    deviceSentAt: received,
    clockOffsetMs: 0,
    receivedAt: received,
    processingStartedAt: o.processingStartedAt ?? received,
    completedAt: done ? received : null,
    resultSummary: o.summary ?? (done ? [] : null),
    createdBy: w.guardId,
    updatedBy: null,
  });
}
