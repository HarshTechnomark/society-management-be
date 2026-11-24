/**
 * The module 17 functions other modules may import (section 8.15) and the start-up hook `registerGate()`. Functions backed by the foundation core are
 * real; the ones owned by a part throw `501 NOT_IMPLEMENTED_IN_FOUNDATION` until the part replaces the body (keep the signature). Other modules reach
 * visitors, guards, SOS and access cards only through this file.
 */
import { Op, type Transaction } from 'sequelize';
import { AccessCard, Visitor, VisitorEntry } from '../../models';
import { registerQueue } from '../../lib/queue';
import { logger } from '../../lib/logger';
import type { Ctx, SystemCtx } from '../../types/context';
import { deposits, type DepositOwnerHooks } from '../accounts/accounts.public';
import { setResidentPorts } from '../residents/residents.public';
import { registerExportProvider, registerPurgeHandler, setSocietyPorts } from '../societies/societies.public';
import { units } from '../society-setup/society-setup.public';
import { entitlements } from '../subscriptions/subscriptions.public';
import { CARD_OPEN, ENTITY, ERR, GATE_QUEUE, LIMIT } from './gate.constants';
import { addForStaff, checkBlock, lift, matchBlacklist } from './gate.blacklist.core';
import { applyGateEvent, registerFoundationEventHandlers } from './gate.events';
import { gateExportProvider } from './gate.exports';
import {
  countGuardDevices,
  hasGuardPin,
  isOnDuty,
  listOnDuty,
  onDutyUserIds,
  revokeAllForSociety,
} from './gate.guards.core';
import { registerGateJobs } from './gate.jobs';
import { registerGateTemplates } from './gate.notify.templates';
import { assertGatePortsReady } from './gate.ports';
import { PURGE_ORDER, PURGE_TABLES, purgeGate } from './gate.purge';
import { notImplemented } from './gate.shared';
import { getActive, getActiveForUnit } from './gate.sos.core';
import { daily, visitorLog } from './gate.admin.reports';
import { decideFromChannel } from './gate.me.channel';
import type { GateEvent, GateEventResult, GateSite } from './gate.types';

export { setGatePorts, gatePortCalls } from './gate.ports';
export type { GatePorts } from './gate.ports';
export { registerGateEventHandler } from './gate.events';
export { gateDevice, deviceOf, siteOf, NO_SITE } from './gate.middleware';
export { gateTx, deferFail } from './gate.shared';
export { ReadTimeoutError } from './gate.admin.reports';
export type { EntryDto, GateEvent, GateEventResult, GateSite } from './gate.types';

// ------------------------------------------------------------------ module 09 (BR-09-72), 25
export const sos = { getActive, getActiveForUnit };

// ------------------------------------------------------------------ module 05, 27
export const guardDevices = {
  revokeAllForSociety: (ctx: Ctx | SystemCtx, societyId: number, t: Transaction): Promise<number> =>
    revokeAllForSociety(ctx, societyId, t),
  hasGuardPin,
};

// ------------------------------------------------------------------ module 01 rooms, 16, 27
export const guardShifts = { isOnDuty, listOnDuty };
export const guards = { onDutyUserIds };

// ------------------------------------------------------------------ modules 19, 20
export const blacklist = {
  check: checkBlock,
  match: (societyId: number, input: { mobile?: string; vehicleNumber?: string; name?: string }) =>
    matchBlacklist(societyId, input),
  add: addForStaff,
  lift,
};

// ------------------------------------------------------------------ module 19, module 16 WhatsApp replies (17.3)
export const visitorEntries = {
  async get(
    societyId: number,
    id: number,
  ): Promise<{
    id: number;
    status: string;
    visitorType: string;
    visitorName: string;
    unitId: number | null;
    vehicleNumber: string | null;
    checkedInAt: Date | null;
    checkedOutAt: Date | null;
  } | null> {
    const e = await VisitorEntry.findOne({ where: { id, societyId } });
    if (!e) return null;
    const v = await Visitor.findByPk(e.visitorId, { attributes: ['name'] });
    return {
      id: e.id,
      status: e.status,
      visitorType: e.visitorType,
      visitorName: v?.name ?? 'Visitor',
      unitId: e.unitId,
      vehicleNumber: e.vehicleNumber,
      checkedInAt: e.checkedInAt,
      checkedOutAt: e.checkedOutAt,
    };
  },
  /** Part 17.3: BR-17-19 with `decisionSource = WHATSAPP` after the approver and permission checks; returns codes, never throws. */
  async decideFromChannel(
    ctx: SystemCtx,
    input: {
      societyId: number;
      entryId: number;
      userId: number;
      decision: 'APPROVE' | 'DENY';
      channel: 'WHATSAPP';
    },
  ): Promise<{ status: string; code?: string }> {
    return decideFromChannel(ctx, input);
  },
};

// ------------------------------------------------------------------ module 19
export const accessCards = {
  /** BR-17-53: an open card (PENDING_DEPOSIT, ISSUED, BLOCKED) with that RFID. */
  async isUidInUse(societyId: number, uid: string): Promise<boolean> {
    return (
      (await AccessCard.count({
        where: { societyId, rfidUid: uid.toUpperCase(), status: { [Op.in]: [...CARD_OPEN] } },
      })) > 0
    );
  },
};

// ------------------------------------------------------------------ module 27 (8.12.3)
export const gateEvents = {
  apply: (
    ctx: Ctx,
    event: GateEvent,
    t: Transaction,
    site: GateSite = { deviceId: null, gateNodeId: null },
  ): Promise<GateEventResult> => applyGateEvent(ctx, site, event, t),
};

// ------------------------------------------------------------------ module 24 readers (parts 17.3 and 17.4)
export type ReadOpts = { deadlineMs: number; replica?: boolean };
export type ListQ = {
  page: number;
  limit: number;
  sortBy: string;
  sortDir: 'asc' | 'desc';
  buildingIds?: number[];
  from?: string;
  to?: string;
  piiClass?: 'masked' | 'unmasked';
};
export const gateReports = {
  /** Part 17.3 (`gate.admin.reports.ts`). */
  async visitorLog(
    societyId: number,
    q: ListQ & { visitorType?: string; status?: string; unitId?: number },
    opts: ReadOpts,
  ): Promise<{
    rows: {
      entryId: number;
      date: string;
      visitorName: string;
      mobile: string | null;
      visitorType: string;
      unitLabel: string | null;
      gate: string | null;
      checkedInAt: string | null;
      checkedOutAt: string | null;
      status: string;
      approvedVia: string | null;
      guestCount: number;
      vehicleNumber: string | null;
    }[];
    total: number;
    totals?: { byType: Record<string, number> };
  }> {
    return visitorLog(societyId, q, opts);
  },
  /** Part 17.4. */
  async incidents(
    _societyId: number,
    _q: ListQ & { severity?: string; category?: string; status?: string },
    _opts: ReadOpts,
  ): Promise<{
    rows: {
      incidentId: number;
      occurredAt: string;
      title: string;
      category: string;
      severity: string;
      status: string;
      location: string | null;
      source: string;
      closedAt: string | null;
    }[];
    total: number;
    totals?: { bySeverity: Record<string, number> };
  }> {
    throw notImplemented('gateReports.incidents');
  },
};
export const gateStats = {
  /** Part 17.3 (`gate.admin.reports.ts`). */
  async daily(
    societyId: number,
    from: string,
    to: string,
  ): Promise<
    {
      date: string;
      entries: number;
      byType: Record<string, number>;
      deliveries: number;
      sos: number;
      incidents: number;
      patrolScanPct: number | null;
    }[]
  > {
    return daily(societyId, from, to);
  },
};

// ------------------------------------------------------------------ module 13 deposit owners (bodies: part 17.4)
export const accessCardDepositHooks: DepositOwnerHooks = {
  async onDepositPaid(_ctx, input) {
    logger.warn({ input }, 'gate access_card onDepositPaid: not implemented in foundation (17.4)');
    throw notImplemented('access_card.onDepositPaid');
  },
  async onDepositRefunded(_ctx, input) {
    logger.warn({ input }, 'gate access_card onDepositRefunded: not implemented in foundation (17.4)');
    throw notImplemented('access_card.onDepositRefunded');
  },
};
export const keyDepositHooks: DepositOwnerHooks = {
  async onDepositPaid(_ctx, input) {
    logger.warn({ input }, 'gate key onDepositPaid: not implemented in foundation (17.4)');
    throw notImplemented('key_register_entry.onDepositPaid');
  },
  async onDepositRefunded(_ctx, input) {
    logger.warn({ input }, 'gate key onDepositRefunded: not implemented in foundation (17.4)');
    throw notImplemented('key_register_entry.onDepositRefunded');
  },
};

/** The module 08 unit guard (section 14): a unit with open access cards cannot be archived or deleted. */
export async function unitHasOpenCards(
  societyId: number,
  unitId: number,
  t?: Transaction,
): Promise<string | null> {
  const n = await AccessCard.count({
    where: { societyId, unitId, status: { [Op.in]: [...CARD_OPEN] } },
    transaction: t,
  });
  return n ? ERR.unitHasOpenCards : null;
}

let depositOwnersRegistered = false;
/**
 * Start-up hook (call after `registerSocieties()`, `registerSocietySetup()`, `registerResidents()`, `registerAccounts()` and `registerCommunication()`;
 * done in `server.ts`, `worker.ts` and `npm run seed`): port guard, templates, export provider, purge handler (order 140), module 05 `guardDevices` port,
 * module 09 `sos.getActive` port, module 08 unit guard, module 13 deposit owners, `limit.guard_devices` usage provider, queue `gate` and its jobs,
 * the foundation's offline event handlers. Idempotent.
 */
export function registerGate(): void {
  assertGatePortsReady();
  registerGateTemplates();
  registerExportProvider(gateExportProvider);
  registerPurgeHandler({ module: 'gate', order: PURGE_ORDER, tables: PURGE_TABLES, purge: purgeGate });
  setSocietyPorts({
    guardDevices: { revokeAllForSociety: (ctx, societyId, t) => revokeAllForSociety(ctx, societyId, t) },
  });
  setResidentPorts({ sos: { getActive } });
  units.registerUnitGuard({
    module: 'gate',
    check: (societyId, unitId, _action, t) => unitHasOpenCards(societyId, unitId, t),
  });
  if (!depositOwnersRegistered) {
    try {
      deposits.registerOwner(ENTITY.accessCard, accessCardDepositHooks);
      deposits.registerOwner(ENTITY.keyEntry, keyDepositHooks);
    } catch (err) {
      logger.warn({ err }, 'gate deposit owners already registered');
    }
    depositOwnersRegistered = true;
  }
  entitlements.registerUsageProvider(LIMIT.guardDevices as never, countGuardDevices);
  registerQueue(
    GATE_QUEUE,
    'Gate: approvals, SOS escalation, passes, deliveries, patrol, shifts, retention',
    10,
  );
  registerGateJobs();
  registerFoundationEventHandlers();
}
