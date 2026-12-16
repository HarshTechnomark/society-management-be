import { GuardDevice, OfflineSyncBatch, Society } from '../../models';
import type { SyncResultSummaryItem } from '../../models/offline-sync-batch.model';
import { addHours, addMinutes, now } from '../../lib/clock';
import type { GateSeedReport } from '../gate/gate.seed';

/**
 * Spec 27 section 7.4 (demo, non-production): sample `offline_sync_batches` rows for Sky Heights on its "Main Gate tablet" (module 17 seed).
 * Green Park is on Starter (no devices, no console), so the samples go to Sky Heights. Idempotent: fixed `clientBatchId`s, an existing one is
 * skipped. Rows hold ids, types, statuses and codes only.
 */
const IDS = {
  completed: '27a00000-0000-4000-8000-000000000001',
  partial: '27a00000-0000-4000-8000-000000000002',
  rerun: '27a00000-0000-4000-8000-000000000003',
};

const item = (
  i: number,
  type: string,
  status: SyncResultSummaryItem['status'],
  entityType: string | null,
  code: string | null = null,
): SyncResultSummaryItem => ({
  i,
  clientEventId: `27e00000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
  type,
  status,
  entityType,
  entityId: null,
  code,
});

export async function seedSyncBatches(): Promise<GateSeedReport> {
  const report: GateSeedReport = { created: [], skipped: [], deviceTokens: {} };
  if (process.env.NODE_ENV === 'production') {
    report.skipped.push('production');
    return report;
  }
  const society = await Society.findOne({ where: { slug: 'sky-heights' } });
  const device = society
    ? await GuardDevice.findOne({ where: { societyId: society.id, name: 'Main Gate tablet' } })
    : null;
  const sender = device?.guardPins?.[0]?.userId;
  if (!society || !device || !sender) {
    report.skipped.push('sky-heights demo device missing');
    return report;
  }
  const at = now();
  const samples: {
    key: keyof typeof IDS;
    hoursAgo: number;
    attempt: number;
    items: SyncResultSummaryItem[];
  }[] = [
    {
      key: 'completed',
      hoursAgo: 30,
      attempt: 1,
      items: [
        item(0, 'VISITOR_ENTRY_CREATE', 'APPLIED', 'visitor_entry'),
        item(1, 'VISITOR_ENTRY_CREATE', 'APPLIED', 'visitor_entry'),
        item(2, 'VISITOR_ENTRY_EXIT', 'APPLIED', 'visitor_entry'),
        item(3, 'DELIVERY_RECEIVE', 'APPLIED', 'delivery'),
        item(4, 'PASS_ADMIT', 'APPLIED', 'visitor_entry'),
        item(5, 'VISITOR_ENTRY_EXIT', 'APPLIED', 'visitor_entry'),
        item(6, 'DELIVERY_COLLECT', 'APPLIED', 'delivery'),
        item(7, 'PATROL_SCAN', 'DUPLICATE', 'patrol_scan'),
      ],
    },
    {
      key: 'partial',
      hoursAgo: 20,
      attempt: 1,
      items: [
        item(0, 'VISITOR_ENTRY_CREATE', 'APPLIED', 'visitor_entry'),
        item(1, 'PASS_ADMIT', 'REJECTED', null, 'PASS_EXPIRED'),
        item(2, 'VISITOR_ENTRY_EXIT', 'CONFLICT', 'visitor_entry', 'EXIT_DUPLICATE'),
      ],
    },
    {
      key: 'rerun',
      hoursAgo: 6,
      attempt: 2,
      items: [
        item(0, 'VISITOR_ENTRY_CREATE', 'APPLIED', 'visitor_entry'),
        item(1, 'KEY_ISSUE', 'APPLIED', 'key_register_entry'),
      ],
    },
  ];
  for (const s of samples) {
    const clientBatchId = IDS[s.key];
    if (await OfflineSyncBatch.findOne({ where: { societyId: society.id!, clientBatchId } })) {
      report.skipped.push(`batch ${s.key}`);
      continue;
    }
    const received = addHours(at, -s.hoursAgo);
    const count = (st: string) => s.items.filter(x => x.status === st).length;
    const rejected = count('REJECTED');
    await OfflineSyncBatch.create({
      societyId: society.id!,
      deviceId: device.id,
      clientBatchId,
      requestHash: clientBatchId.replace(/-/g, '').padEnd(64, '0'),
      status: rejected ? 'PARTIAL' : 'COMPLETED',
      attemptCount: s.attempt,
      schemaVersion: 1,
      appVersion: '1.0.0',
      recoveredFromQuarantine: false,
      eventCount: s.items.length,
      appliedCount: count('APPLIED'),
      duplicateCount: count('DUPLICATE'),
      conflictCount: count('CONFLICT'),
      rejectedCount: rejected,
      firstSeq: 100 + s.hoursAgo,
      lastSeq: 100 + s.hoursAgo + s.items.length - 1,
      oldestEventAt: addMinutes(received, -45),
      newestEventAt: addMinutes(received, -5),
      deviceSentAt: received,
      clockOffsetMs: -4200,
      receivedAt: s.attempt > 1 ? addMinutes(received, -10) : received,
      processingStartedAt: received,
      completedAt: addMinutes(received, 1),
      resultSummary: s.items,
      createdBy: sender,
      updatedBy: s.attempt > 1 ? sender : null,
    });
    report.created.push(`batch ${s.key}`);
  }
  return report;
}
