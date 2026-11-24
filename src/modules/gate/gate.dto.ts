import { Op, type Transaction } from 'sequelize';
import {
  BlacklistEntry,
  Visitor,
  type Delivery,
  type SosAlert,
  type VisitorEntry,
  type VisitorPass,
} from '../../models';
import { maskMobile } from './gate.crypto';
import { maskToDays } from './gate.rules';
import { nodeNames, unitLabels, userNames } from './gate.shared';
import type { EntryDto } from './gate.types';

/**
 * DTO mappers shared by the gate, resident and admin routes. Masking follows BR-17-59: full mobiles only when `unmasked` (members with
 * `residents.contacts.view`; the route decides). `/me/*` (`viewer: 'RESIDENT'`) never carries `watchlist` or `syncConflict`.
 */
export interface EntryViewer {
  viewer: 'GATE' | 'ADMIN' | 'RESIDENT';
  unmasked?: boolean;
}

export async function entryDtos(
  societyId: number,
  rows: VisitorEntry[],
  v: EntryViewer,
  t?: Transaction,
): Promise<EntryDto[]> {
  if (!rows.length) return [];
  // sequential: inside a caller's transaction the queries share one connection
  const visitors = await Visitor.findAll({
    where: { id: { [Op.in]: [...new Set(rows.map(r => r.visitorId))] } },
    transaction: t,
  });
  const units = await unitLabels(
    societyId,
    rows.map(r => r.unitId),
    t,
  );
  const gates = await nodeNames(
    societyId,
    rows.flatMap(r => [r.entryGateNodeId, r.exitGateNodeId]),
    t,
  );
  const watch =
    v.viewer === 'RESIDENT'
      ? []
      : await BlacklistEntry.findAll({
          where: { id: { [Op.in]: rows.map(r => r.blacklistEntryId).filter((x): x is number => !!x) } },
          attributes: ['id', 'reason'],
          transaction: t,
        });
  const vMap = new Map(visitors.map(x => [x.id, x]));
  const wMap = new Map(watch.map(x => [x.id, x.reason]));
  return rows.map(r => {
    const vis = vMap.get(r.visitorId);
    const gate = (id: number | null) => (id ? { id, name: gates.get(id) ?? '' } : null);
    const dto: EntryDto = {
      id: r.id,
      status: r.status,
      visitorType: r.visitorType,
      destination: r.destination,
      unitId: r.unitId,
      unitLabel: r.unitId ? (units.get(r.unitId) ?? null) : null,
      visitor: {
        id: r.visitorId,
        name: vis?.name ?? 'Visitor',
        mobileMasked: maskMobile(vis?.mobile),
        ...(v.unmasked ? { mobile: vis?.mobile ?? null } : {}),
        visitCount: vis?.visitCount ?? 0,
        lastVisitAt: vis?.lastVisitAt ?? null,
      },
      purpose: r.purpose,
      guestCount: r.guestCount,
      vehicleNumber: r.vehicleNumber,
      source: r.source,
      passId: r.passId,
      decisionSource: r.decisionSource,
      decidedByName: r.decidedByName,
      decidedAt: r.decidedAt,
      decisionNote: r.decisionNote,
      approvalExpiresAt: r.approvalExpiresAt,
      approvalRequestCount: r.approvalRequestCount,
      approverCount: r.approverCount,
      entryGate: gate(r.entryGateNodeId),
      exitGate: gate(r.exitGateNodeId),
      checkedInAt: r.checkedInAt,
      checkedOutAt: r.checkedOutAt,
      expectedMinutes: r.expectedMinutes,
      isOvernight: !!r.isOvernight,
      hasPhoto: !!r.photoFileId,
      watchlist: r.blacklistEntryId
        ? { entryId: r.blacklistEntryId, reason: wMap.get(r.blacklistEntryId) ?? '' }
        : null,
      syncConflict: r.syncConflict,
      version: r.version,
      createdAt: r.createdAt,
    };
    if (v.viewer === 'RESIDENT') {
      const d = dto as Partial<EntryDto>;
      delete d.watchlist;
      delete d.syncConflict;
    }
    return dto;
  });
}
export const entryDto = async (
  societyId: number,
  row: VisitorEntry,
  v: EntryViewer,
  t?: Transaction,
): Promise<EntryDto> => (await entryDtos(societyId, [row], v, t))[0]!;

/** Pass without secrets (admin lists never carry the code or QR token, 8.10.4). */
export async function passDto(p: VisitorPass) {
  const [units, hosts] = await Promise.all([unitLabels(p.societyId, [p.unitId]), userNames([p.hostUserId])]);
  return {
    id: p.id,
    passType: p.passType,
    hostType: p.hostType,
    status: p.status,
    unitId: p.unitId,
    unitLabel: p.unitId ? (units.get(p.unitId) ?? null) : null,
    hostUserId: p.hostUserId,
    hostName: hosts.get(p.hostUserId) ?? null,
    visitorType: p.visitorType,
    visitorName: p.visitorName,
    visitorMobileMasked: maskMobile(p.visitorMobile),
    purpose: p.purpose,
    guestCount: p.guestCount,
    validFrom: p.validFrom,
    validUntil: p.validUntil,
    maxEntries: p.maxEntries,
    startDate: p.startDate,
    endDate: p.endDate,
    daysOfWeek: p.daysOfWeek ? maskToDays(p.daysOfWeek) : null,
    windowStart: p.windowStart ? p.windowStart.slice(0, 5) : null,
    windowEnd: p.windowEnd ? p.windowEnd.slice(0, 5) : null,
    entriesUsed: p.entriesUsed,
    lastUsedAt: p.lastUsedAt,
    notifyOnEntry: !!p.notifyOnEntry,
    noteForGuard: p.noteForGuard,
    cancelledAt: p.cancelledAt,
    cancelReason: p.cancelReason,
    version: p.version,
    createdAt: p.createdAt,
  };
}

/** Delivery without the code (gate and admin). Residents add `collectCode` themselves (`deliveryCode`). */
export async function deliveryDto(d: Delivery, now: Date) {
  const units = await unitLabels(d.societyId, [d.unitId]);
  return {
    id: d.id,
    unitId: d.unitId,
    unitLabel: units.get(d.unitId) ?? null,
    courierName: d.courierName,
    recipientName: d.recipientName,
    packageCount: d.packageCount,
    shelfLabel: d.shelfLabel,
    isPerishable: !!d.isPerishable,
    status: d.status,
    receivedAt: d.receivedAt,
    ageHours: Math.floor((now.getTime() - d.receivedAt.getTime()) / 3_600_000),
    codeLocked: d.codeAttempts >= 5,
    handoverAllowed: !!d.handoverAllowedUntil && d.handoverAllowedUntil.getTime() > now.getTime(),
    hasPhoto: !!d.photoFileId,
    collectedAt: d.collectedAt,
    collectedByName: d.collectedByName,
    collectMethod: d.collectMethod,
    returnedAt: d.returnedAt,
    returnReason: d.returnReason,
    version: d.version,
  };
}

/** SOS for lists and realtime (no mobile; `/gate/sos/active` adds `raisedByMobile` itself, 8.8.3). */
export async function sosDto(s: SosAlert) {
  const [units, nodes, users] = await Promise.all([
    unitLabels(s.societyId, [s.unitId]),
    nodeNames(s.societyId, [s.locationNodeId]),
    userNames([s.raisedByUserId, s.acknowledgedByUserId]),
  ]);
  return {
    id: s.id,
    status: s.status,
    category: s.category,
    raisedVia: s.raisedVia,
    unitId: s.unitId,
    unitLabel: s.unitId ? (units.get(s.unitId) ?? null) : null,
    locationNodeId: s.locationNodeId,
    locationName: s.locationNodeId ? (nodes.get(s.locationNodeId) ?? null) : null,
    raisedByUserId: s.raisedByUserId,
    raisedByName: users.get(s.raisedByUserId) ?? null,
    note: s.note,
    escalationLevel: s.escalationLevel,
    acknowledgedByName: s.acknowledgedByUserId ? (users.get(s.acknowledgedByUserId) ?? null) : null,
    acknowledgedAt: s.acknowledgedAt,
    responderStatus: s.responderStatus,
    resolvedAt: s.resolvedAt,
    resolutionNote: s.resolutionNote,
    incidentId: s.incidentId,
    version: s.version,
    createdAt: s.createdAt,
  };
}
