import { Op, type WhereOptions } from 'sequelize';
import { AuditLog, SosAlert, User, sequelize } from '../../models';
import { now } from '../../lib/clock';
import { AppError, NotFoundError } from '../../utils/errors';
import { pageMeta, type PageMeta } from '../../utils/pagination';
import type { Ctx } from '../../types/context';
import {
  AUDIT,
  ENTITY,
  ERR,
  LIMITS,
  SOS_OPEN,
  type SosCategory,
  type SosOutcome,
  type SosStatus,
} from './gate.constants';
import { actionReplayOf, nodeNames, societyIdOf, unitLabels, userNames } from './gate.shared';
import {
  acknowledgeSos,
  cancelSos,
  raiseSos,
  resolveSos,
  setResponderStatus,
  sosItem,
} from './gate.sos.core';
import type { GateSite, SosRaiseInput, SosRaiseResult } from './gate.types';

/**
 * Part 17.4 SOS services (8.8): each write runs the foundation core in its own transaction (audit inside, notifications and realtime after commit);
 * the readers build the 8.8.3 shapes and the admin timeline from the 9.2 audit rows. SOS is never plan-gated (BR-17-38).
 */
const DAY = 86_400_000;

// ------------------------------------------------------------------ DTO (same keys as the foundation `sosDto`, batched for lists)
export async function sosDtos(rows: SosAlert[]) {
  if (!rows.length) return [];
  const societyId = rows[0]!.societyId;
  const units = await unitLabels(
    societyId,
    rows.map(r => r.unitId),
  );
  const nodes = await nodeNames(
    societyId,
    rows.map(r => r.locationNodeId),
  );
  const users = await userNames(
    rows.flatMap(r => [r.raisedByUserId, r.acknowledgedByUserId, r.resolvedByUserId]),
  );
  return rows.map(s => ({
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
    resolvedByName: s.resolvedByUserId ? (users.get(s.resolvedByUserId) ?? null) : null,
    resolvedAt: s.resolvedAt,
    resolutionNote: s.resolutionNote,
    incidentId: s.incidentId,
    version: s.version,
    createdAt: s.createdAt,
  }));
}
export const sosDtoOf = async (s: SosAlert) => (await sosDtos([s]))[0]!;

// ------------------------------------------------------------------ timeline (admin detail, `{ at, label, byName, note }`)
export interface TimelineItem {
  at: Date;
  label: string;
  byName: string | null;
  note: string | null;
}
/** The 9.2 audit rows of one record as timeline items (oldest first). */
export async function auditTimeline(
  societyId: number,
  entityType: string,
  entityId: number,
  label: (action: string, after: Record<string, unknown>) => string | null,
  noteOf: (action: string, row: AuditLog) => string | null = (_a, r) => r.reason,
): Promise<TimelineItem[]> {
  const rows = await AuditLog.findAll({
    where: { societyId, entityType, entityId: String(entityId) },
    order: [
      ['createdAt', 'ASC'],
      ['id', 'ASC'],
    ],
    limit: 200,
  });
  const out: TimelineItem[] = [];
  for (const r of rows) {
    const l = label(r.action, (r.after ?? {}) as Record<string, unknown>);
    if (!l) continue;
    out.push({
      at: r.createdAt!,
      label: l,
      byName: r.actorUserId ? r.actorName : null,
      note: noteOf(r.action, r),
    });
  }
  return out;
}

function sosLabel(action: string, after: Record<string, unknown>): string | null {
  switch (action) {
    case AUDIT.sosRaised:
      return 'SOS raised';
    case AUDIT.sosEscalated:
      return `Escalated to level ${String(after.escalationLevel ?? '')}`.trim();
    case AUDIT.sosAcknowledged:
      return 'Acknowledged';
    case AUDIT.sosStatusUpdated:
      return after.responderStatus === 'REACHED' ? 'Responder reached' : 'Responder on the way';
    case AUDIT.sosResolved:
      return after.status === 'FALSE_ALARM' ? 'Closed as false alarm' : 'Resolved';
    case AUDIT.sosCancelled:
      return 'Cancelled by the raiser';
    default:
      return null;
  }
}

// ------------------------------------------------------------------ writes
export async function raise(
  ctx: Ctx,
  via: 'RESIDENT_APP' | 'GATE' | 'ADMIN',
  site: GateSite | undefined,
  body: SosRaiseInput,
): Promise<SosRaiseResult> {
  return sequelize.transaction(t => raiseSos(ctx, { via, site }, body, t));
}
/**
 * 27.6 replay of an online SOS action (BR-17-57): the console sends `clientEventId` on acknowledge and resolve, and may resend the same request
 * after a lost answer, or later as a batch event. The first call stores the id in its audit row; a repeat on the same alert answers the alert
 * as it is now (`200`) instead of `409 SOS_ALREADY_ACKNOWLEDGED` / `INVALID_STATE`; the same id on another alert is `409 CLIENT_EVENT_CONFLICT`.
 */
async function actionReplay(ctx: Ctx, action: string, id: number, clientEventId: string | null | undefined) {
  if (!clientEventId) return null;
  const societyId = societyIdOf(ctx);
  const since = new Date(now().getTime() - (LIMITS.offlineMaxHours + 24) * 3_600_000);
  const prior = await actionReplayOf(societyId, action, clientEventId, since);
  if (!prior) return null;
  if (prior.entityId !== id)
    throw new AppError(409, ERR.clientEventConflict, 'This event was already applied to another SOS', [
      { field: 'clientEventId', message: 'Used for another SOS' },
    ]);
  const s = await SosAlert.findOne({ where: { id, societyId } });
  if (!s) throw new NotFoundError(ERR.sosNotFound, 'SOS not found');
  return sosDtoOf(s);
}

export async function acknowledge(ctx: Ctx, id: number, clientEventId?: string | null) {
  const replay = await actionReplay(ctx, AUDIT.sosAcknowledged, id, clientEventId);
  if (replay) return replay;
  const s = await sequelize.transaction(t =>
    acknowledgeSos(ctx, id, t, { clientEventId: clientEventId ?? null }),
  );
  return sosDtoOf(s);
}
export async function responder(ctx: Ctx, id: number, status: 'ON_THE_WAY' | 'REACHED') {
  const s = await sequelize.transaction(t => setResponderStatus(ctx, id, status, t));
  return sosDtoOf(s);
}
export async function resolve(
  ctx: Ctx,
  id: number,
  body: { outcome: SosOutcome; note: string; createIncident?: boolean; clientEventId?: string },
) {
  const replay = await actionReplay(ctx, AUDIT.sosResolved, id, body.clientEventId);
  if (replay) return replay;
  const s = await sequelize.transaction(t =>
    resolveSos(
      ctx,
      id,
      {
        outcome: body.outcome,
        note: body.note,
        createIncident: body.createIncident,
        clientEventId: body.clientEventId ?? null,
      },
      t,
    ),
  );
  return sosDtoOf(s);
}
export async function cancel(ctx: Ctx, id: number, reason: string | null) {
  const s = await sequelize.transaction(t => cancelSos(ctx, id, reason, t));
  return sosDtoOf(s);
}

// ------------------------------------------------------------------ reads (8.8.3)
/** `GET /gate/sos/active`: RAISED and ACKNOWLEDGED alerts, newest first, with the raiser's mobile unmasked (guards must call). */
export async function activeForGate(societyId: number) {
  const rows = await SosAlert.findAll({
    where: { societyId, status: { [Op.in]: [...SOS_OPEN] } },
    order: [['createdAt', 'DESC']],
    limit: 50,
  });
  const mobiles = new Map(
    (
      await User.findAll({
        where: { id: { [Op.in]: [...new Set(rows.map(r => r.raisedByUserId))] } },
        attributes: ['id', 'mobile'],
      })
    ).map(u => [u.id, u.mobile]),
  );
  const out = [];
  for (const s of rows)
    out.push({
      ...(await sosItem(s)),
      raisedByMobile: mobiles.get(s.raisedByUserId) ?? null,
      // 27.6 (additive): the console shows the responder buttons only to the acknowledging guard (BR-17-43) and the raiser's channel
      raisedVia: s.raisedVia,
      acknowledgedByUserId: s.acknowledgedByUserId,
      acknowledgedAt: s.acknowledgedAt,
      responderUpdatedAt: s.responderUpdatedAt,
    });
  return out;
}

/** The caller's alerts: those of `ctx.unitIds` and the ones the caller raised from the app, in the active society. */
const mineWhere = (ctx: Ctx): WhereOptions => {
  const units = ctx.unitIds ?? [];
  return {
    societyId: societyIdOf(ctx),
    [Op.or]: [
      ...(units.length ? [{ unitId: { [Op.in]: units } }] : []),
      { raisedByUserId: ctx.user?.id ?? 0, raisedVia: 'RESIDENT_APP' },
    ],
  };
};

/** `GET /me/sos`: alerts of `ctx.unitIds` (and the caller's own) from the last 90 days, open first. */
export async function listMine(
  ctx: Ctx,
  q: { page: number; limit: number },
): Promise<{ data: Awaited<ReturnType<typeof sosDtos>>; pagination: PageMeta }> {
  const where: WhereOptions = {
    ...mineWhere(ctx),
    createdAt: { [Op.gte]: new Date(now().getTime() - 90 * DAY) },
  };
  const { rows, count } = await SosAlert.findAndCountAll({
    where,
    order: [
      [sequelize.literal("(`status` IN ('RAISED','ACKNOWLEDGED'))"), 'DESC'],
      ['createdAt', 'DESC'],
      ['id', 'DESC'],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return { data: await sosDtos(rows), pagination: pageMeta(q.page, q.limit, count) };
}

/**
 * `GET /me/sos/:id` (module 25 `/help/sos/[id]`): one alert of the caller's flats, same keys as a `GET /me/sos` item. No 90-day window (a deep link
 * to an older alert still opens); another flat or society is `404 SOS_NOT_FOUND`.
 */
export async function getMine(ctx: Ctx, id: number) {
  const s = await SosAlert.findOne({ where: { ...mineWhere(ctx), id } });
  if (!s) throw new NotFoundError(ERR.sosNotFound, 'SOS not found');
  return sosDtoOf(s);
}

export interface SosListQuery {
  status?: SosStatus;
  from?: string;
  to?: string;
  unitId?: number;
  category?: SosCategory;
  page: number;
  limit: number;
  sortBy: 'createdAt';
  sortOrder: 'asc' | 'desc';
}
const istStart = (ymd: string) => new Date(`${ymd}T00:00:00.000+05:30`);
const istEnd = (ymd: string) => new Date(istStart(ymd).getTime() + DAY);

/** `GET /security/sos` (8.8.3). */
export async function listAdmin(societyId: number, q: SosListQuery) {
  const where: Record<string | symbol, unknown> = { societyId };
  if (q.status) where.status = q.status;
  if (q.category) where.category = q.category;
  if (q.unitId) where.unitId = q.unitId;
  if (q.from || q.to)
    where.createdAt = {
      ...(q.from ? { [Op.gte]: istStart(q.from) } : {}),
      ...(q.to ? { [Op.lt]: istEnd(q.to) } : {}),
    };
  const { rows, count } = await SosAlert.findAndCountAll({
    where,
    order: [
      ['createdAt', q.sortOrder.toUpperCase()],
      ['id', q.sortOrder.toUpperCase()],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return { data: await sosDtos(rows), pagination: pageMeta(q.page, q.limit, count) };
}

/** `GET /security/sos/:id`: the alert with its timeline (raised, escalations, acknowledged, responder updates, resolved). */
export async function detail(societyId: number, id: number) {
  const s = await SosAlert.findOne({ where: { id, societyId } });
  if (!s) throw new NotFoundError(ERR.sosNotFound, 'SOS not found');
  const timeline = await auditTimeline(societyId, ENTITY.sos, s.id, sosLabel, (action, r) =>
    action === AUDIT.sosResolved ? s.resolutionNote : action === AUDIT.sosRaised ? s.note : r.reason,
  );
  return { ...(await sosDtoOf(s)), timeline };
}
