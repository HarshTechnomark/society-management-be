import { Op } from 'sequelize';
import {
  BlacklistEntry,
  Delivery,
  GuardShift,
  KeyRegisterEntry,
  LocationNode,
  PatrolRound,
  SosAlert,
  Visitor,
  VisitorEntry,
  VisitorPass,
} from '../../models';
import { addHours, now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import type { Ctx } from '../../types/context';
import { entitlements } from '../subscriptions/subscriptions.public';
import { residents, moveRequests, renovationPermits } from '../residents/residents.public';
import { units as setupUnits } from '../society-setup/society-setup.public';
import { ENT, SOS_OPEN } from './gate.constants';
import { decryptCode, offlineHash, offlineSalt, passPublicKey } from './gate.crypto';
import { maskToDays, localDate, overstayDue } from './gate.rules';
import { passesForWindow } from './gate.passes.core';
import { assertGateNode, gateSettings, societyIdOf, unitLabels } from './gate.shared';
import type { GateSite } from './gate.types';

/**
 * Part 17.2: 8.12.1 offline bootstrap and 8.12.2 gate summary. The bootstrap carries hashes only (`codeHashOffline`, `mobileHashOffline` with a salt
 * per device per day), never a code, a mobile or the HMAC `mobileHash`.
 */

const CHUNK = 10;
async function inChunks<T, R>(items: T[], fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += CHUNK)
    out.push(...(await Promise.all(items.slice(i, i + CHUNK).map(fn))));
  return out;
}
const hhmm = (t: string | null) => (t ? t.slice(0, 5) : null);

export async function bootstrap(ctx: Ctx, site: GateSite, q: { since?: string }) {
  const societyId = societyIdOf(ctx);
  const at = now();
  const since = q.since ? new Date(q.since) : null;
  const today = localDate(at);
  const salt = offlineSalt(site.deviceId ?? 0, today);
  const s = await gateSettings(societyId);

  const gates = await LocationNode.findAll({
    where: { societyId, status: 'ACTIVE', nodeType: 'AREA', areaType: 'GATE' },
    order: [
      ['sortOrder', 'ASC'],
      ['id', 'ASC'],
    ],
    attributes: ['id', 'name'],
  });
  const unitRows = await setupUnits.listActive(societyId);
  const approverCounts = await inChunks(unitRows, async u => {
    try {
      return (await residents.visitorApproverUserIds(societyId, u.id)).length;
    } catch (err) {
      logger.warn({ err, unitId: u.id }, 'gate bootstrap approver count failed');
      return 0;
    }
  });

  // passes valid in the next 24 hours (one-time windows overlapping now … now + 24 h, active recurring passes); with `since`, only changed ones
  const window = await passesForWindow(societyId, at, addHours(at, 24));
  const passes = since ? window.filter(p => p.updatedAt > since) : window;
  const revoked = await VisitorPass.findAll({
    where: {
      societyId,
      status: { [Op.in]: ['CANCELLED', 'EXPIRED', 'USED'] },
      updatedAt: { [Op.gt]: since ?? addHours(at, -24) },
    },
    attributes: ['id'],
    order: [['id', 'ASC']],
  });

  // blacklist: ACTIVE entries (with `since`, those changed after it); removed ones are listed by id
  const blWhere: Record<string | symbol, unknown> = {
    societyId,
    status: 'ACTIVE',
    [Op.or]: [{ expiresAt: null }, { expiresAt: { [Op.gt]: at } }],
  };
  if (since) blWhere.updatedAt = { [Op.gt]: since };
  const blRows = (await entitlements.isFeatureOn(societyId, ENT.blacklist as never))
    ? await BlacklistEntry.findAll({ where: blWhere, order: [['id', 'ASC']] })
    : [];
  const removedBl = since
    ? await BlacklistEntry.findAll({
        where: {
          societyId,
          updatedAt: { [Op.gt]: since },
          [Op.or]: [{ status: 'REMOVED' }, { expiresAt: { [Op.lte]: at } }],
        },
        attributes: ['id'],
      })
    : [];
  // BR-27-48: the mobile comes from `mobileEnc` (encrypted on create); rows from before that column fall back to a visitor with the same HMAC
  const hashes = blRows
    .filter(b => !b.mobileEnc)
    .map(b => b.mobileHash)
    .filter((x): x is string => !!x);
  const known = hashes.length
    ? await Visitor.findAll({
        where: { societyId, mobileHash: { [Op.in]: hashes }, mobile: { [Op.ne]: null } },
        attributes: ['mobileHash', 'mobile'],
      })
    : [];
  const mobileOf = new Map(known.map(v => [v.mobileHash!, v.mobile!]));
  const blMobile = (b: BlacklistEntry): string | null => {
    if (b.mobileEnc) {
      try {
        return decryptCode(b.mobileEnc);
      } catch (err) {
        logger.warn({ err, blacklistEntryId: b.id }, 'gate bootstrap blacklist mobile unreadable');
        return null;
      }
    }
    return b.mobileHash ? (mobileOf.get(b.mobileHash) ?? null) : null;
  };

  const inside = await VisitorEntry.findAll({
    where: { societyId, status: 'INSIDE' },
    order: [['checkedInAt', 'DESC']],
    limit: 500,
  });
  const visitors = inside.length
    ? await Visitor.findAll({
        where: { id: { [Op.in]: [...new Set(inside.map(e => e.visitorId))] } },
        attributes: ['id', 'name'],
      })
    : [];
  const vNames = new Map(visitors.map(v => [v.id, v.name]));
  const labels = await unitLabels(
    societyId,
    inside.map(e => e.unitId),
  );

  const safe = async <T>(name: string, fn: () => Promise<T[]>): Promise<T[]> => {
    try {
      return await fn();
    } catch (err) {
      logger.warn({ err, name }, 'gate bootstrap module 09 reader failed');
      return [];
    }
  };

  return {
    generatedAt: at,
    society: {
      id: societyId,
      name: ctx.society?.name ?? '',
      timezone: ctx.society?.timezone ?? 'Asia/Kolkata',
    },
    settings: {
      approvalMode: s.approvalMode,
      approvalTimeoutSeconds: s.approvalTimeoutSeconds,
      capturePhoto: s.capturePhoto,
      deliveryDefault: s.deliveryDefault,
      passGraceMinutes: s.passGraceMinutes,
      overstayMinutes: s.overstayMinutes,
    },
    gates: gates.map(g => ({ id: g.id!, name: g.name })),
    units: unitRows.map((u, i) => ({
      id: u.id,
      label: u.label,
      buildingId: u.buildingId,
      floor: u.floor,
      approverCount: approverCounts[i] ?? 0,
    })),
    offlineSalt: salt,
    passPublicKey: passPublicKey(),
    passes: passes.map(p => ({
      id: p.id,
      passType: p.passType,
      unitId: p.unitId,
      visitorName: p.visitorName,
      visitorType: p.visitorType,
      codeHashOffline: offlineHash(salt, decryptCode(p.codeEnc)),
      qrNonce: p.qrNonce,
      validFrom: p.validFrom,
      validUntil: p.validUntil,
      maxEntries: p.maxEntries,
      entriesUsed: p.entriesUsed,
      guestCount: p.guestCount,
      startDate: p.startDate,
      endDate: p.endDate,
      daysOfWeek: p.daysOfWeek ? maskToDays(p.daysOfWeek) : null,
      windowStart: hhmm(p.windowStart),
      windowEnd: hhmm(p.windowEnd),
      lastUsedDate: p.lastUsedDate,
      status: p.status,
    })),
    revokedPassIds: revoked.map(p => p.id),
    blacklist: blRows.map(b => ({
      id: b.id,
      action: b.action,
      mobileHashOffline: (m => (m ? offlineHash(salt, m) : null))(blMobile(b)),
      mobileLast4: b.mobileLast4,
      vehicleNumber: b.vehicleNumber,
      personName: b.personName,
      reason: b.reason,
    })),
    removedBlacklistIds: removedBl.map(b => b.id),
    moveRequests: await safe('moveRequests', () => moveRequests.listForGate(societyId, today)),
    renovationPermits: await safe(
      'renovationPermits',
      () => renovationPermits.listForGate(societyId, today) as Promise<unknown[]>,
    ),
    insideNow: inside.map(e => ({
      entryId: e.id,
      visitorName: vNames.get(e.visitorId) ?? 'Visitor',
      unitLabel: e.unitId ? (labels.get(e.unitId) ?? null) : null,
      checkedInAt: e.checkedInAt,
    })),
  };
}

/** 8.12.2 counters for the device's gate, another gate of the society, or `all`. SOS and patrol rounds are society-wide. */
export async function gateSummary(ctx: Ctx, site: GateSite, q: { gateNodeId?: number | 'all' }) {
  const societyId = societyIdOf(ctx);
  const at = now();
  let gate: number | null = null;
  if (q.gateNodeId === undefined) gate = site.gateNodeId;
  else if (q.gateNodeId !== 'all') gate = (await assertGateNode(societyId, q.gateNodeId)).id;
  const g = <T extends object>(key: string, w: T): T => (gate ? { ...w, [key]: gate } : w);

  const insideRows = await VisitorEntry.findAll({
    where: g('entryGateNodeId', { societyId, status: 'INSIDE' }),
    attributes: ['id', 'checkedInAt', 'expectedMinutes', 'isOvernight', 'visitorType', 'overstayAlertedAt'],
  });
  const s = await gateSettings(societyId);
  const overstayNow = insideRows.filter(e =>
    overstayDue({ ...e.get(), isOvernight: !!e.isOvernight, overstayAlertedAt: null }, s.overstayMinutes, at),
  ).length;
  const waitingNow = await VisitorEntry.count({
    where: g('entryGateNodeId', { societyId, status: { [Op.in]: ['WAITING', 'TIMED_OUT'] } }),
  });
  const parcelsAtGate = await Delivery.count({
    where: g('receivedGateNodeId', { societyId, status: 'AT_GATE' }),
  });
  const keysOut = await KeyRegisterEntry.count({
    where: g('issuedGateNodeId', { societyId, status: 'OUT' }),
  });
  const openSos = await SosAlert.count({ where: { societyId, status: { [Op.in]: [...SOS_OPEN] } } });
  const roundsDueNext2h = await PatrolRound.count({
    where: { societyId, status: 'SCHEDULED', scheduledStart: { [Op.between]: [at, addHours(at, 2)] } },
  });
  const onDutyGuards = await GuardShift.count({ where: g('gateNodeId', { societyId, status: 'ON_DUTY' }) });
  return {
    gateNodeId: gate,
    insideNow: insideRows.length,
    waitingNow,
    overstayNow,
    parcelsAtGate,
    keysOut,
    openSos,
    roundsDueNext2h,
    onDutyGuards,
  };
}
