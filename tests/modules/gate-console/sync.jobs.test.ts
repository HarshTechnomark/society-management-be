import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GuardDevice, OfflineSyncBatch, Society, closeDb } from '../../../src/models';
import { addMs, now } from '../../../src/lib/clock';
import { drainQueues } from '../../../src/lib/queue';
import { invalidateSociety } from '../../../src/modules/access-control/access-control.public';
import { codeDefinitions } from '../../../src/modules/communication/communication.registry';
import { exportProviders } from '../../../src/modules/societies/societies.exports';
import { purgeHandlerList } from '../../../src/modules/societies/societies.purge';
import { runSyncBatchPurge, runSyncStaleSweep } from '../../../src/modules/gate-console/gate-console.jobs';
import { seedSyncBatches } from '../../../src/modules/gate-console/gate-console.seed';
import { lifecycleColumns } from '../../helpers/access';
import { gateWorld, type GateWorld } from '../../helpers/gate';
import { batchRow, syncWorld } from './sync.helpers';

/**
 * Module 27.1 jobs and module 05 contract (spec 27 sections 9.1, 9.4, 13.4): T27-10 (stale sweep), T27-22 (purge job), T27-23 (purge
 * handler order), T27-24 (export), the section 10 templates and the 7.4 seed. Clock: 2026-11-01 10:00 IST.
 */
let w: GateWorld;
const D = 86_400_000;

afterAll(async () => {
  await drainQueues();
  await closeDb();
});
beforeAll(async () => {
  ({ w } = await syncWorld('STANDARD'));
}, 240_000);

describe('gate:sync-stale-sweep (9.1, T27-10)', () => {
  it('PROCESSING batches started more than 15 minutes ago become FAILED with completedAt; younger ones stay', async () => {
    const old = await batchRow(w, { status: 'PROCESSING', processingStartedAt: addMs(now(), -16 * 60_000) });
    const young = await batchRow(w, {
      status: 'PROCESSING',
      processingStartedAt: addMs(now(), -14 * 60_000),
    });
    expect(await runSyncStaleSweep()).toBe(1);
    await old.reload();
    await young.reload();
    expect(old.status).toBe('FAILED');
    expect(old.completedAt).not.toBeNull();
    expect(young.status).toBe('PROCESSING');
    expect(await runSyncStaleSweep()).toBe(0);
    await young.destroy();
    await old.destroy();
  });
});

describe('gate:sync-batch-purge (BR-27-42, T27-22)', () => {
  it('deletes rows received more than 90 days ago only; a CLOSED society is skipped', async () => {
    const old = await batchRow(w, { receivedAt: addMs(now(), -91 * D) });
    const keep = await batchRow(w, { receivedAt: addMs(now(), -89 * D) });
    const other = await gateWorld('STANDARD');
    const closedOld = await batchRow(
      { sid: other.sid, device: other.device, guardId: other.guardId },
      { receivedAt: addMs(now(), -100 * D) },
    );
    await Society.update(lifecycleColumns('CLOSED') as never, { where: { id: other.sid } });
    await invalidateSociety(other.sid);
    expect(await runSyncBatchPurge()).toBe(1);
    expect(await OfflineSyncBatch.findByPk(old.id)).toBeNull();
    expect(await OfflineSyncBatch.findByPk(keep.id)).not.toBeNull();
    expect(await OfflineSyncBatch.findByPk(closedOld.id)).not.toBeNull();
    expect(await runSyncBatchPurge()).toBe(0); // deleting nothing is a no-op
  });
});

describe('module 05 export and purge (9.4, 13.4)', () => {
  it('T27-24 export gate-sync: offline_sync_batches.csv rows with resultSummary as JSON text and no requestHash', async () => {
    const p = exportProviders().find(x => x.module === 'gate-sync')!;
    expect(p.tables.map(t => [t.name, t.file])).toEqual([
      ['offline_sync_batches', 'offline_sync_batches.csv'],
    ]);
    await batchRow(w, {
      summary: [
        {
          i: 0,
          clientEventId: '6f9c2a1e-3b1d-4c55-9a8e-1d2f3a4b5c6d',
          type: 'PASS_ADMIT',
          status: 'REJECTED',
          entityType: null,
          entityId: null,
          code: 'PASS_EXPIRED',
        },
      ],
    });
    const rows: Record<string, unknown>[] = [];
    for await (const r of p.tables[0]!.stream(w.sid)) rows.push(r);
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(r).not.toHaveProperty('requestHash');
      expect(typeof r.resultSummary).toBe('string');
      expect(r.societyId).toBe(w.sid);
    }
    const withCode = rows.find(r => String(r.resultSummary).includes('PASS_EXPIRED'))!;
    expect(JSON.parse(String(withCode.resultSummary))[0]).toMatchObject({
      code: 'PASS_EXPIRED',
      type: 'PASS_ADMIT',
    });
  });

  it('T27-23 purge: gate-sync (141) runs before gate (140); batches and devices go without an FK error', async () => {
    const list = purgeHandlerList().map(h => h.module);
    expect(list.indexOf('gate-sync')).toBeGreaterThanOrEqual(0);
    expect(list.indexOf('gate-sync')).toBeLessThan(list.indexOf('gate'));
    const other = await gateWorld('STANDARD');
    await batchRow({ sid: other.sid, device: other.device, guardId: other.guardId });
    for (const h of purgeHandlerList().filter(x => x.module === 'gate-sync' || x.module === 'gate'))
      await h.purge(other.sid);
    expect(await OfflineSyncBatch.count({ where: { societyId: other.sid } })).toBe(0);
    expect(await GuardDevice.count({ where: { societyId: other.sid } })).toBe(0);
  });
});

describe('templates (section 10)', () => {
  it('gate.sync_rejected (in-app and push) and gate.device_clock_wrong (in-app) in 4 languages, module 27, admin audience', () => {
    const defs = codeDefinitions().filter(
      d => d.key === 'gate.sync_rejected' || d.key === 'gate.device_clock_wrong',
    );
    expect(defs.map(d => d.key).sort()).toEqual(['gate.device_clock_wrong', 'gate.sync_rejected']);
    for (const d of defs) {
      expect(Object.keys(d.text).sort()).toEqual(['en-IN', 'gu-IN', 'hi-IN', 'mr-IN']);
      expect(d).toMatchObject({ category: 'VISITORS', deliveryClass: 'STANDARD', audience: 'ADMIN' });
      for (const t of Object.values(d.text))
        expect((t as { inAppBody: string }).inAppBody).toContain('{{deviceName}}');
    }
    expect(defs.find(d => d.key === 'gate.sync_rejected')!.defaultChannels).toEqual(['IN_APP', 'PUSH']);
    expect(defs.find(d => d.key === 'gate.device_clock_wrong')!.defaultChannels).toEqual(['IN_APP']);
  });
});

describe('seed (7.4)', () => {
  it('three sample batches on the Sky Heights main gate tablet; a second run skips them', async () => {
    await Society.update({ slug: 'sky-heights' }, { where: { id: w.sid } });
    const device = (await GuardDevice.findByPk(w.device.id))!;
    device.guardPins = [
      { userId: w.guardId, pinHash: 'x', setAt: now().toISOString(), failedCount: 0, lockedUntil: null },
    ] as never;
    device.changed('guardPins', true);
    await device.save();
    const before = await OfflineSyncBatch.count({ where: { societyId: w.sid } });
    const r = await seedSyncBatches();
    expect(r.created).toHaveLength(3);
    const rows = await OfflineSyncBatch.findAll({
      where: { societyId: w.sid, appVersion: '1.0.0' },
      order: [['id', 'ASC']],
    });
    expect(rows.map(x => [x.status, x.eventCount, x.attemptCount, x.rejectedCount])).toEqual([
      ['COMPLETED', 8, 1, 0],
      ['PARTIAL', 3, 1, 1],
      ['COMPLETED', 2, 2, 0],
    ]);
    expect(rows[1]!.resultSummary!.find(s => s.status === 'REJECTED')!.code).toBe('PASS_EXPIRED');
    const again = await seedSyncBatches();
    expect([again.created.length, again.skipped.length]).toEqual([0, 3]);
    expect(await OfflineSyncBatch.count({ where: { societyId: w.sid } })).toBe(before + 3);
  });
});
