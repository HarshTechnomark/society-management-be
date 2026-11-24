import { Op, type WhereOptions } from 'sequelize';
import { AuditLog, Visitor, VisitorEntry, sequelize } from '../../models';
import { maskMobile } from './gate.crypto';
import { now } from '../../lib/clock';
import { audit } from '../../utils/audit';
import { AppError, NotFoundError, UnprocessableError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { AUDIT, ENTITY, ERR, LIMITS } from './gate.constants';
import { entryDto, entryDtos } from './gate.dto';
import { NO_SITE } from './gate.middleware';
import { assertHistoryRange, IST_OFFSET_MS } from './gate.rules';
import { gateTx, societyIdOf } from './gate.shared';
import type { EntryDto } from './gate.types';
import { exitEntry, lockEntry } from './gate.visitors.core';
import type { EntryFilters } from './gate.admin.validation';
import {
  approvedVia,
  canSeeMobiles,
  pagination,
  photoUrl,
  resolveRange,
  todayRange,
  type Paging,
} from './gate.admin.shared';

/** Admin visitor log (8.11.1 to 8.11.3): list, detail with timeline, photo link, CSV export, admin exit. */

const like = (s: string) => `%${s.replace(/[\\%_]/g, m => `\\${m}`)}%`;
const lit = (sql: string) => sequelize.literal(sql);
const esc = (v: unknown) => sequelize.escape(v as string);

/** The `where` of the visitor log; also used by `gateReports.visitorLog` (module 24). */
export function entryWhere(
  societyId: number,
  q: Partial<EntryFilters> & { buildingIds?: number[] },
  range: { from: Date; to: Date } | null,
): WhereOptions {
  const and: WhereOptions[] = [{ societyId }];
  if (range) and.push({ createdAt: { [Op.gte]: range.from, [Op.lt]: range.to } });
  if (q.status?.length) and.push({ status: { [Op.in]: q.status } });
  if (q.visitorType?.length) and.push({ visitorType: { [Op.in]: q.visitorType } });
  if (q.decisionSource?.length) and.push({ decisionSource: { [Op.in]: q.decisionSource } });
  if (q.unitId) and.push({ unitId: q.unitId });
  if (q.gateNodeId)
    and.push({ [Op.or]: [{ entryGateNodeId: q.gateNodeId }, { exitGateNodeId: q.gateNodeId }] });
  if (q.buildingId)
    and.push({
      unitId: {
        [Op.in]: lit(
          `(SELECT id FROM units WHERE societyId = ${Number(societyId)} AND buildingId = ${Number(q.buildingId)})`,
        ),
      },
    });
  if (q.buildingIds)
    and.push({
      unitId: {
        [Op.in]: lit(
          `(SELECT id FROM units WHERE societyId = ${Number(societyId)} AND buildingId IN (${
            q.buildingIds.length ? q.buildingIds.map(Number).join(',') : 'NULL'
          }))`,
        ),
      },
    });
  if (q.conflictsOnly) and.push({ syncConflict: { [Op.ne]: null } });
  if (q.q) {
    const l = esc(like(q.q));
    const or: WhereOptions[] = [
      { purpose: { [Op.like]: like(q.q) } },
      {
        visitorId: {
          [Op.in]: lit(`(SELECT id FROM visitors WHERE societyId = ${Number(societyId)} AND name LIKE ${l})`),
        },
      },
      {
        unitId: {
          [Op.in]: lit(`(SELECT id FROM units WHERE societyId = ${Number(societyId)} AND label LIKE ${l})`),
        },
      },
    ];
    if (/^\d{4}$/.test(q.q))
      or.push({
        visitorId: {
          [Op.in]: lit(
            `(SELECT id FROM visitors WHERE societyId = ${Number(societyId)} AND mobile LIKE ${esc(`%${q.q}`)})`,
          ),
        },
      });
    and.push({ [Op.or]: or });
  }
  return { [Op.and]: and };
}

/**
 * The range of an admin query (BR-17-27: at most 92 days, `422 BUSINESS_RULE_FAILED`). Default today; "Inside now" (`status=INSIDE` alone, no dates)
 * is not limited to today so a visitor who came in yesterday still shows.
 */
function adminRange(q: Partial<EntryFilters>): { from: Date; to: Date } | null {
  if (!q.from && !q.to && q.status?.length === 1 && q.status[0] === 'INSIDE') return null;
  const r = resolveRange(q, todayRange());
  assertHistoryRange('ADMIN', r.from, new Date(r.to.getTime() - 1), r.from);
  if (r.to.getTime() <= r.from.getTime())
    throw new UnprocessableError(ERR.businessRuleFailed, '`from` must be before `to`', [
      { field: 'from', message: '`from` must be before `to`' },
    ]);
  return r;
}

const withVia = (d: EntryDto) => ({ ...d, approvedVia: approvedVia(d.decisionSource) });

export async function listEntries(ctx: Ctx, q: EntryFilters & Paging) {
  const societyId = societyIdOf(ctx);
  const where = entryWhere(societyId, q, adminRange(q));
  const { rows, count } = await VisitorEntry.findAndCountAll({
    where,
    order: [
      [q.sortBy, q.sortOrder.toUpperCase()],
      ['id', q.sortOrder.toUpperCase()],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  const dtos = await entryDtos(societyId, rows, { viewer: 'ADMIN', unmasked: false });
  return { items: dtos.map(withVia), pagination: pagination(q, count) };
}

const TIMELINE_LABEL: Record<string, string> = {
  [AUDIT.entryCreated]: 'Entry recorded',
  [AUDIT.entryDecided]: 'Decision recorded',
  [AUDIT.entryResent]: 'Approval re-requested',
  [AUDIT.entryTimedOut]: 'Approval timed out',
  [AUDIT.entryCheckedIn]: 'Checked in',
  [AUDIT.entryExited]: 'Exited',
  [AUDIT.entryAutoExited]: 'Auto exited',
  [AUDIT.entryCancelled]: 'Cancelled',
  [AUDIT.entryPhotoAdded]: 'Photo added',
};
const STATUS_WORD: Record<string, string> = {
  APPROVED: 'Approved',
  DENIED: 'Denied',
  INSIDE: 'Let in',
  WAITING: 'Waiting for approval',
};

/** Detail (8.11.1 `GET /:id`): the entry with `approvedVia` and `timeline[{ at, label, byName, note }]` from the 9.2 audit rows. */
export async function getEntry(ctx: Ctx, id: number) {
  const societyId = societyIdOf(ctx);
  const e = await VisitorEntry.findOne({ where: { id, societyId } });
  if (!e) throw new NotFoundError(ERR.entryNotFound, 'Visitor entry not found');
  const dto = await entryDto(societyId, e, { viewer: 'ADMIN', unmasked: false });
  const rows = await AuditLog.findAll({
    where: {
      societyId,
      entityType: ENTITY.visitorEntry,
      entityId: String(id),
      action: { [Op.ne]: MOBILE_REVEALED },
    },
    order: [['id', 'ASC']],
  });
  const timeline: { at: Date | undefined; label: string; byName: string | null; note: string | null }[] =
    rows.map(r => {
      const after = (r.after ?? {}) as Record<string, unknown>;
      let label = TIMELINE_LABEL[r.action] ?? r.action;
      if (r.action === AUDIT.entryDecided || r.action === AUDIT.entryCreated) {
        const word = STATUS_WORD[String(after.status)];
        if (word) label = `${label}: ${word}`;
      }
      if (r.action === AUDIT.entryExited && after.syncConflict === 'EXIT_DUPLICATE')
        label = 'Exit time corrected';
      return {
        at: r.createdAt,
        label,
        byName: r.actorName,
        note: r.reason ?? (typeof after.decisionNote === 'string' ? after.decisionNote : null),
      };
    });
  if (!timeline.length) timeline.push({ at: e.createdAt, label: 'Entry recorded', byName: null, note: null });
  return { ...withVia(dto), timeline };
}

/** Audit action of a mobile reveal (module 09 pattern `residents.resident.contacts_revealed`; the foundation's `AUDIT` has no key for it). */
export const MOBILE_REVEALED = 'gate.visitor_entry.mobile_revealed';

/**
 * `GET /visitors/entries/:id/mobile` → `{ mobile }` (spec 11.1, BR-17-59): the list and detail always carry `mobileMasked`; the full number is
 * served here to holders of `residents.contacts.view` only, with an audit row per reveal (as module 09 `GET /residents/:id?reveal=contacts`).
 */
export async function revealEntryMobile(ctx: Ctx, id: number): Promise<{ mobile: string | null }> {
  const societyId = societyIdOf(ctx);
  const e = await VisitorEntry.findOne({ where: { id, societyId }, attributes: ['id', 'visitorId'] });
  if (!e) throw new NotFoundError(ERR.entryNotFound, 'Visitor entry not found');
  const v = await Visitor.findOne({
    where: { id: e.visitorId, societyId },
    attributes: ['id', 'name', 'mobile', 'anonymisedAt'],
  });
  const mobile = v && !v.anonymisedAt ? (v.mobile ?? null) : null;
  await sequelize.transaction(t =>
    audit(
      ctx,
      {
        action: MOBILE_REVEALED,
        entityType: ENTITY.visitorEntry,
        entityId: id,
        entityLabel: v?.name ?? null,
        after: { mobileMasked: mobile ? maskMobile(mobile) : null },
        societyId,
      },
      t,
    ),
  );
  return { mobile };
}

/** `GET /visitors/entries/:id/photo-url` → `{ url, expiresAt }` (404 PHOTO_NOT_AVAILABLE). */
export async function entryPhotoUrl(ctx: Ctx, id: number) {
  const societyId = societyIdOf(ctx);
  const e = await VisitorEntry.findOne({
    where: { id, societyId },
    attributes: ['id', 'photoFileId', 'createdAt'],
  });
  if (!e) throw new NotFoundError(ERR.entryNotFound, 'Visitor entry not found');
  return photoUrl(e.photoFileId, e.createdAt);
}

// ------------------------------------------------------------------ export (8.11.2)
export function csvCell(v: unknown): string {
  let s = v === null || v === undefined ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
/** `YYYY-MM-DD HH:MM` in society time. */
export const localStamp = (d: Date | string | null): string => {
  if (!d) return '';
  const x = new Date(new Date(d).getTime() + IST_OFFSET_MS).toISOString();
  return `${x.slice(0, 10)} ${x.slice(11, 16)}`;
};
export const EXPORT_COLUMNS = [
  'Name',
  'Type',
  'Purpose',
  'Flat',
  'Gate',
  'In',
  'Out',
  'Approved via',
  'Guests',
  'Vehicle',
  'Mobile',
] as const;

/** CSV of the filtered log (at most 10,000 rows, `422 EXPORT_TOO_LARGE`); Mobile is full only with `residents.contacts.view`. Audit `.exported`. */
export async function exportEntries(
  ctx: Ctx,
  q: EntryFilters,
): Promise<{ csv: string; rows: number; filename: string }> {
  const societyId = societyIdOf(ctx);
  const range = adminRange(q);
  const where = entryWhere(societyId, q, range);
  const total = await VisitorEntry.count({ where });
  if (total > LIMITS.exportMaxRows)
    throw new UnprocessableError(ERR.exportTooLarge, 'More than 10,000 rows: narrow the filters', [
      { field: 'from', message: `${total} rows` },
    ]);
  const rows = await VisitorEntry.findAll({
    where,
    order: [
      [q.sortBy, q.sortOrder.toUpperCase()],
      ['id', q.sortOrder.toUpperCase()],
    ],
  });
  const unmasked = canSeeMobiles(ctx);
  const dtos = await entryDtos(societyId, rows, { viewer: 'ADMIN', unmasked });
  const lines = [EXPORT_COLUMNS.join(',')];
  for (const d of dtos)
    lines.push(
      [
        d.visitor.name,
        d.visitorType,
        d.purpose,
        d.unitLabel ?? (d.destination === 'SOCIETY_OFFICE' ? 'Society office' : ''),
        d.entryGate?.name ?? '',
        localStamp(d.checkedInAt),
        localStamp(d.checkedOutAt),
        approvedVia(d.decisionSource) ?? '',
        d.guestCount,
        d.vehicleNumber ?? '',
        unmasked ? (d.visitor.mobile ?? '') : (d.visitor.mobileMasked ?? ''),
      ]
        .map(csvCell)
        .join(','),
    );
  const filter = {
    ...q,
    from: range?.from.toISOString() ?? null,
    to: range?.to.toISOString() ?? null,
  };
  await audit(ctx, {
    action: AUDIT.entryExported,
    entityType: ENTITY.visitorEntry,
    entityId: 'export',
    after: { filter, rows: dtos.length, mobiles: unmasked ? 'full' : 'masked' },
    societyId,
  });
  const day = new Date(now().getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
  return { csv: `${lines.join('\r\n')}\r\n`, rows: dtos.length, filename: `visitor-log-${day}.csv` };
}

// ------------------------------------------------------------------ admin exit (8.11.3)
/** INSIDE → EXITED by an admin with a reason and the version (`409 INVALID_STATE` unless INSIDE, `409 STALE_VERSION`). */
export async function adminExit(ctx: Ctx, id: number, input: { reason: string; version: number }) {
  const societyId = societyIdOf(ctx);
  const dto = await gateTx(async t => {
    const e = await lockEntry(societyId, id, t, input.version);
    if (e.status !== 'INSIDE')
      throw new AppError(409, ERR.invalidState, `The visitor is not inside (${e.status})`);
    return exitEntry(ctx, NO_SITE, id, { reason: input.reason, version: input.version, admin: true }, t);
  });
  return withVia(dto);
}
