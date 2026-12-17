import { Op, type Order, type WhereOptions } from 'sequelize';
import { GuardDevice, LocationNode, OfflineSyncBatch, User } from '../../models';
import { addMs, now } from '../../lib/clock';
import { NotFoundError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { getPlatformSetting } from '../platform-ops/platform-ops.public';
import { settings } from '../society-setup/society-setup.public';
import { entitlements } from '../subscriptions/subscriptions.public';
import type { GateDeviceInfo } from '../gate/gate.middleware';
import { ERR, FEATURE_FLAGS, LIMITS, PLATFORM_SETTING, SETTING } from './gate-console.constants';
import type { AdminListQuery } from './gate-console.validation';

/** Section 8.5 (config), 8.6 (device history), 8.7 and 8.8 (admin list and detail). */

const pagination = (page: number, limit: number, total: number) => ({
  page,
  limit,
  total,
  totalPages: Math.max(1, Math.ceil(total / limit)),
});

// ------------------------------------------------------------------ 8.5
export interface ConsoleConfig {
  serverTime: string;
  society: { id: number; name: string; timezone: string; status: string };
  device: { id: number; name: string; gateNodeId: number | null; gateName: string | null };
  settings: {
    idleLockSeconds: number;
    offlineMaxHours: number;
    requireFullscreen: boolean;
    emergencyContacts: { label: string; number: string }[];
  };
  features: Record<string, boolean>;
  permissions: string[];
  limits: { outboxEvents: number; mediaFiles: number; mediaMegabytes: number; batchEvents: number };
  app: { minAppVersion: string; latestAppVersion: string };
}

export async function consoleConfig(ctx: Ctx, device: GateDeviceInfo): Promise<ConsoleConfig> {
  const society = ctx.society!;
  const raw = await settings.getMany(society.id, Object.values(SETTING));
  const on = new Set(await entitlements.getFeatures(society.id));
  const features = Object.fromEntries(
    Object.entries(FEATURE_FLAGS).map(([flag, keys]) => [flag, keys === true || keys.some(k => on.has(k))]),
  );
  const gate = device.gateNodeId
    ? await LocationNode.findOne({
        where: { id: device.gateNodeId, societyId: society.id },
        attributes: ['name'],
      })
    : null;
  return {
    serverTime: now().toISOString(),
    society: { id: society.id, name: society.name, timezone: society.timezone, status: society.status },
    device: { id: device.id, name: device.name, gateNodeId: device.gateNodeId, gateName: gate?.name ?? null },
    settings: {
      idleLockSeconds: Number(raw[SETTING.idleLockSeconds]),
      offlineMaxHours: Number(raw[SETTING.offlineMaxHours]),
      requireFullscreen: Boolean(raw[SETTING.requireFullscreen]),
      emergencyContacts: (raw[SETTING.emergencyContacts] as { label: string; number: string }[]) ?? [],
    },
    features,
    permissions: [...(ctx.permissions ?? [])].filter(p => p.startsWith('gate.')).sort(),
    limits: {
      outboxEvents: LIMITS.outboxEvents,
      mediaFiles: LIMITS.mediaFiles,
      mediaMegabytes: LIMITS.mediaMegabytes,
      batchEvents: LIMITS.maxEvents,
    },
    app: {
      minAppVersion: String(await getPlatformSetting(PLATFORM_SETTING.minAppVersion)),
      latestAppVersion: String(await getPlatformSetting(PLATFORM_SETTING.latestAppVersion)),
    },
  };
}

// ------------------------------------------------------------------ 8.6
const HISTORY_ATTRS = [
  'id',
  'clientBatchId',
  'status',
  'eventCount',
  'appliedCount',
  'duplicateCount',
  'conflictCount',
  'rejectedCount',
  'receivedAt',
  'completedAt',
] as const;

export async function deviceHistory(
  device: GateDeviceInfo,
  q: { status?: string; page: number; limit: number },
): Promise<{ data: Record<string, unknown>[]; pagination: ReturnType<typeof pagination> }> {
  const where: WhereOptions = {
    societyId: device.societyId,
    deviceId: device.id,
    receivedAt: { [Op.gte]: addMs(now(), -LIMITS.historyDays * 86_400_000) },
    ...(q.status ? { status: q.status } : {}),
  };
  const { rows, count } = await OfflineSyncBatch.findAndCountAll({
    where,
    attributes: [...HISTORY_ATTRS],
    order: [
      ['receivedAt', 'DESC'],
      ['id', 'DESC'],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return {
    data: rows.map(r => Object.fromEntries(HISTORY_ATTRS.map(k => [k, r.get(k)]))),
    pagination: pagination(q.page, q.limit, count),
  };
}

// ------------------------------------------------------------------ 8.7, 8.8
/** Start of a society-time (IST) day as an instant. */
const dayStart = (ymd: string) => new Date(`${ymd}T00:00:00.000+05:30`);

async function names(rows: OfflineSyncBatch[]) {
  const devices = await GuardDevice.findAll({
    where: { id: { [Op.in]: [...new Set(rows.map(r => r.deviceId))] } },
    attributes: ['id', 'name'],
  });
  const users = await User.findAll({
    where: { id: { [Op.in]: [...new Set(rows.map(r => r.createdBy))] } },
    attributes: ['id', 'name'],
  });
  return {
    device: new Map(devices.map(d => [d.id, d.name])),
    user: new Map(users.map(u => [u.id!, u.name])),
  };
}

function listItem(r: OfflineSyncBatch, n: Awaited<ReturnType<typeof names>>) {
  return {
    id: r.id,
    deviceId: r.deviceId,
    deviceName: n.device.get(r.deviceId) ?? null,
    clientBatchId: r.clientBatchId,
    status: r.status,
    attemptCount: r.attemptCount,
    appVersion: r.appVersion,
    eventCount: r.eventCount,
    appliedCount: r.appliedCount,
    duplicateCount: r.duplicateCount,
    conflictCount: r.conflictCount,
    rejectedCount: r.rejectedCount,
    oldestEventAt: r.oldestEventAt,
    newestEventAt: r.newestEventAt,
    receivedAt: r.receivedAt,
    completedAt: r.completedAt,
    recoveredFromQuarantine: Boolean(r.recoveredFromQuarantine),
    senderName: n.user.get(r.createdBy) ?? null,
  };
}

export async function adminList(societyId: number, q: AdminListQuery) {
  const received: Record<symbol, Date> = {};
  if (q.from) received[Op.gte] = dayStart(q.from);
  if (q.to) received[Op.lt] = addMs(dayStart(q.to), 86_400_000);
  const where: WhereOptions = {
    societyId,
    ...(q.deviceId ? { deviceId: q.deviceId } : {}),
    ...(q.status ? { status: q.status } : {}),
    ...(q.hasRejected ? { rejectedCount: { [Op.gt]: 0 } } : {}),
    ...(q.from || q.to ? { receivedAt: received } : {}),
  };
  const dir = q.sortOrder === 'asc' ? 'ASC' : 'DESC';
  const order: Order = [
    [q.sortBy, dir],
    ['id', dir],
  ];
  const { rows, count } = await OfflineSyncBatch.findAndCountAll({
    where,
    attributes: { exclude: ['resultSummary', 'requestHash'] },
    order,
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  const all = await OfflineSyncBatch.findAll({
    where,
    attributes: ['status', 'eventCount', 'rejectedCount', 'conflictCount', 'oldestEventAt'],
  });
  const pending = all.filter(r => r.status === 'PROCESSING' || r.status === 'FAILED');
  const oldest = pending.length ? Math.min(...pending.map(r => r.oldestEventAt.getTime())) : null;
  const n = await names(rows);
  return {
    data: rows.map(r => listItem(r, n)),
    summary: {
      batches: all.length,
      events: all.reduce((s, r) => s + r.eventCount, 0),
      rejected: all.reduce((s, r) => s + r.rejectedCount, 0),
      conflicts: all.reduce((s, r) => s + r.conflictCount, 0),
      oldestPendingAgeHours:
        oldest === null ? null : Math.round(((now().getTime() - oldest) / 3_600_000) * 10) / 10,
    },
    pagination: pagination(q.page, q.limit, count),
  };
}

/**
 * 11.3 "a device has not synced for more than 24 hours" (D25). One row per ACTIVE device of the society, whatever the list filters.
 * `lastSyncedAt` = the later of the newest COMPLETED / PARTIAL batch and the last heartbeat that reported an empty queue
 * (`pendingQueueSize = 0`: nothing was waiting, so the device was in sync then). `notSynced` is true when that time (or, when the device
 * never synced, its `pairedAt`) is more than 24 hours old.
 */
export async function deviceSyncHealth(societyId: number) {
  const devices = await GuardDevice.findAll({
    where: { societyId, status: 'ACTIVE' },
    attributes: ['id', 'name', 'pairedAt', 'lastSeenAt', 'appVersion', 'pendingQueueSize'],
    order: [['id', 'ASC']],
  });
  if (!devices.length) return [];
  const byDevice = new Map<number, Date | null>();
  for (const d of devices) {
    const row = await OfflineSyncBatch.findOne({
      where: { societyId, deviceId: d.id, status: { [Op.in]: ['COMPLETED', 'PARTIAL'] } },
      attributes: ['receivedAt'],
      order: [['receivedAt', 'DESC']],
    });
    byDevice.set(d.id, row?.receivedAt ?? null);
  }
  const cutoff = now().getTime() - LIMITS.notSyncedHours * 3_600_000;
  return devices.map(d => {
    const lastBatchAt = byDevice.get(d.id) ?? null;
    const emptyAt = d.pendingQueueSize === 0 ? d.lastSeenAt : null;
    const times = [lastBatchAt, emptyAt].filter((x): x is Date => !!x).map(x => x.getTime());
    const lastSyncedAt = times.length ? new Date(Math.max(...times)) : null;
    const since = lastSyncedAt ?? d.pairedAt;
    return {
      deviceId: d.id,
      deviceName: d.name,
      appVersion: d.appVersion,
      lastSeenAt: d.lastSeenAt,
      pendingQueueSize: d.pendingQueueSize,
      lastBatchAt,
      lastSyncedAt,
      notSynced: !!since && since.getTime() < cutoff,
    };
  });
}

export async function adminDetail(societyId: number, id: number) {
  const r = await OfflineSyncBatch.findOne({ where: { id, societyId } });
  if (!r) throw new NotFoundError(ERR.notFound, 'Sync batch not found');
  const n = await names([r]);
  return {
    ...listItem(r, n),
    schemaVersion: r.schemaVersion,
    firstSeq: r.firstSeq,
    lastSeq: r.lastSeq,
    deviceSentAt: r.deviceSentAt,
    clockOffsetMs: r.clockOffsetMs,
    processingStartedAt: r.processingStartedAt,
    resultSummary: r.resultSummary ?? [],
  };
}
