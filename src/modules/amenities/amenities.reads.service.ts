import { Op, type WhereOptions } from 'sequelize';
import { Amenity, AuditLog, Booking, Unit, sequelize } from '../../models';
import { now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import { audit } from '../../utils/audit';
import { UnprocessableError, NotFoundError } from '../../utils/errors';
import { pageMeta, type PageMeta } from '../../utils/pagination';
import type { Ctx } from '../../types/context';
import { publicStatus } from '../approvals/approvals.public';
import { locations } from '../society-setup/society-setup.public';
import {
  APPROVAL_TYPE,
  AUDIT,
  ENTITY,
  ERR,
  FINAL_STATUSES,
  LIMITS,
  PERM,
  type BookingAction,
  type BookingStatus,
} from './amenities.constants';
import { bookingDtos } from './amenities.dto';
import { lifecycle } from './amenities.lifecycle';
import { amenityPorts } from './amenities.ports';
import { allowedActions, cancelPlan, creditPreview } from './amenities.rules';
import {
  amenitySettings,
  bookingNotFound,
  damagePhotos,
  rangeWithin,
  societyIdOf,
  unitLabels,
  userNames,
} from './amenities.shared';
import { invalidState } from './amenities.state';
import type { BookingDto } from './amenities.types';

/**
 * Part 18.3 readers (8.10, 8.11, 8.20): admin list, detail and CSV export; resident list and detail (with the check-in token); the ICS file.
 * A HELD/PAYMENT booking is synced with `lifecycle.syncPayment` before it is shown (BR-18-28); a failing sync never fails the read.
 */

export interface AdminListQuery {
  status?: BookingStatus[];
  amenityId?: number;
  unitId?: number;
  bookedFor?: 'UNIT' | 'SOCIETY';
  from?: string;
  to?: string;
  depositStatus?: string;
  damageStatus?: string;
  q?: string;
  page: number;
  limit: number;
  sortBy: 'startAt' | 'createdAt' | 'bookingNo';
  sortOrder: 'asc' | 'desc';
}
export interface MeListQuery {
  unitId?: number;
  scope: 'UPCOMING' | 'PAST';
  page: number;
  limit: number;
}

const iso = (d: Date | null | undefined): string | null => (d ? new Date(d).toISOString() : null);
const n = (v: unknown): number => Number(v ?? 0);
const likeEscape = (s: string): string => s.replace(/[\\%_]/g, c => `\\${c}`);

/** BR-18-28 on read: sync a HELD/PAYMENT booking; returns the fresh row (or the given one when the sync fails). */
export async function syncIfHeld(ctx: Ctx, b: Booking): Promise<Booking> {
  if (b.status !== 'HELD' || b.holdReason !== 'PAYMENT') return b;
  try {
    return await sequelize.transaction(t => lifecycle.syncPayment(ctx, b.id, t));
  } catch (err) {
    logger.warn({ err, bookingId: b.id }, 'amenities syncPayment on read failed');
    return b;
  }
}
async function syncRows(ctx: Ctx, rows: Booking[]): Promise<Booking[]> {
  const out: Booking[] = [];
  for (const r of rows) out.push(await syncIfHeld(ctx, r));
  return out;
}

function assertRange(from?: string, to?: string): void {
  if (from && to && !rangeWithin(from, to, LIMITS.listRangeMaxDays))
    throw new UnprocessableError(ERR.rangeTooLarge, 'Choose a range of at most 366 days', [
      { field: 'to', message: 'At most 366 days after from' },
    ]);
}

async function adminWhere(
  societyId: number,
  q: Omit<AdminListQuery, 'page' | 'limit' | 'sortBy' | 'sortOrder'>,
) {
  assertRange(q.from, q.to);
  const and: WhereOptions[] = [{ societyId }];
  if (q.status?.length) and.push({ status: { [Op.in]: q.status } });
  if (q.amenityId) and.push({ amenityId: q.amenityId });
  if (q.unitId) and.push({ unitId: q.unitId });
  if (q.bookedFor) and.push({ bookedFor: q.bookedFor });
  if (q.from) and.push({ localDate: { [Op.gte]: q.from } });
  if (q.to) and.push({ localDate: { [Op.lte]: q.to } });
  if (q.depositStatus) and.push({ depositStatus: q.depositStatus });
  if (q.damageStatus) and.push({ damageStatus: q.damageStatus });
  if (q.q) {
    const pattern = `%${likeEscape(q.q)}%`;
    const units = await Unit.findAll({
      where: { societyId, label: { [Op.like]: pattern } },
      attributes: ['id'],
      limit: 500,
    });
    and.push({
      [Op.or]: [
        { bookingNo: { [Op.like]: pattern } },
        ...(units.length ? [{ unitId: { [Op.in]: units.map(u => u.id!) } }] : []),
      ],
    });
  }
  return { [Op.and]: and };
}

// ------------------------------------------------------------------ 8.10 admin list and export
export async function listBookings(
  ctx: Ctx,
  q: AdminListQuery,
): Promise<{ data: BookingDto[]; pagination: PageMeta }> {
  const societyId = societyIdOf(ctx);
  const where = await adminWhere(societyId, q);
  const { rows, count } = await Booking.findAndCountAll({
    where,
    order: [
      [q.sortBy, q.sortOrder.toUpperCase()],
      ['id', q.sortOrder.toUpperCase()],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  const synced = await syncRows(ctx, rows);
  return { data: await bookingDtos(societyId, synced), pagination: pageMeta(q.page, q.limit, count) };
}

const CSV_COLUMNS = [
  'Booking no',
  'Amenity',
  'Unit',
  'Booked for',
  'Booked by',
  'Date',
  'Slot',
  'Status',
  'Headcount',
  'Fee',
  'Invoice total',
  'Credited',
  'Deposit',
  'Deposit status',
  'Damage charged',
  'Created at',
];
export function csvCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  let s = v instanceof Date ? v.toISOString() : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // CSV injection guard
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
export const rupees = (paise: number): string => {
  const abs = Math.abs(paise);
  return `${paise < 0 ? '-' : ''}${Math.trunc(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
};

export async function exportBookings(
  ctx: Ctx,
  q: Omit<AdminListQuery, 'page' | 'limit'>,
): Promise<{ csv: string; rows: number; filename: string }> {
  const societyId = societyIdOf(ctx);
  const where = await adminWhere(societyId, q);
  const total = await Booking.count({ where });
  if (total > LIMITS.exportMaxRows)
    throw new UnprocessableError(
      ERR.rangeTooLarge,
      'Too many bookings to export. Narrow the dates or filters.',
      [{ field: 'from', message: `${total} bookings match; the maximum is ${LIMITS.exportMaxRows}` }],
    );
  const rows = await Booking.findAll({
    where,
    order: [
      [q.sortBy, q.sortOrder.toUpperCase()],
      ['id', q.sortOrder.toUpperCase()],
    ],
    limit: LIMITS.exportMaxRows,
  });
  const amenityIds = [...new Set(rows.map(r => r.amenityId))];
  const names = new Map(
    (
      await Amenity.findAll({
        where: { societyId, id: amenityIds },
        attributes: ['id', 'name'],
        paranoid: false,
      })
    ).map(a => [a.id, a.name]),
  );
  const labels = await unitLabels(
    societyId,
    rows.map(r => r.unitId),
  );
  const people = await userNames(rows.map(r => r.bookedByUserId));
  const lines = [CSV_COLUMNS.join(',')];
  for (const b of rows)
    lines.push(
      [
        b.bookingNo,
        names.get(b.amenityId) ?? '',
        b.unitId ? (labels.get(b.unitId) ?? '') : '',
        b.bookedFor,
        people.get(b.bookedByUserId) ?? '',
        b.localDate,
        b.slotLabel,
        b.status,
        b.headcount,
        rupees(n(b.feePaise)),
        rupees(n(b.chargeTotalPaise)),
        rupees(n(b.creditedPaise)),
        rupees(n(b.depositPaise)),
        b.depositStatus,
        rupees(n(b.damageChargedPaise)),
        b.createdAt,
      ]
        .map(csvCell)
        .join(','),
    );
  await audit(ctx, {
    action: AUDIT.exported,
    entityType: ENTITY.booking,
    entityId: 'export',
    after: { filters: q, rowCount: rows.length },
    societyId,
  });
  const day = now().toISOString().slice(0, 10);
  return { csv: `${lines.join('\r\n')}\r\n`, rows: rows.length, filename: `bookings-${day}.csv` };
}

// ------------------------------------------------------------------ detail (8.10, 8.11)
const TIMELINE_LABEL: Record<string, string> = {
  [AUDIT.bookingCreated]: 'Booked',
  [AUDIT.bookingWaitlisted]: 'Joined the waitlist',
  [AUDIT.offerMade]: 'Slot offered from the waitlist',
  [AUDIT.offerAccepted]: 'Offer accepted',
  [AUDIT.bookingApproved]: 'Approved',
  [AUDIT.bookingRejected]: 'Rejected',
  [AUDIT.bookingHeld]: 'Held for payment',
  [AUDIT.checkoutStarted]: 'Payment started',
  [AUDIT.bookingConfirmed]: 'Confirmed',
  [AUDIT.latePayment]: 'Late payment received',
  [AUDIT.bookingCancelled]: 'Cancelled',
  [AUDIT.bookingExpired]: 'Expired',
  [AUDIT.checkedIn]: 'Checked in',
  [AUDIT.checkedOut]: 'Checked out',
  [AUDIT.noShow]: 'Marked no-show',
  [AUDIT.completed]: 'Completed',
  [AUDIT.damageRecorded]: 'Damage recorded',
  [AUDIT.damageCharged]: 'Damage charged',
  [AUDIT.damageWaived]: 'Damage waived',
  [AUDIT.depositReleased]: 'Deposit released',
  [AUDIT.depositUpdated]: 'Deposit updated',
  [AUDIT.duesOverridden]: 'Dues check overridden',
};
export const timelineLabel = (action: string): string => TIMELINE_LABEL[action] ?? action;

/** All columns of the row, JSON-ready (dates ISO, money as numbers), without the check-in token. */
export function plainBooking(b: Booking): Record<string, unknown> {
  const p = { ...(b.get({ plain: true }) as Record<string, unknown>) };
  delete p.checkInToken;
  delete p.exclusiveSlotKey;
  for (const [k, v] of Object.entries(p)) {
    if (v instanceof Date) p[k] = v.toISOString();
    else if (v !== null && (k.endsWith('Paise') || /Id$/.test(k) || k === 'id')) p[k] = Number(v);
  }
  for (const k of ['isAdminBooking', 'rulesOverridden', 'isForGuests', 'isExclusive']) p[k] = Boolean(p[k]);
  return p;
}

const RECEIVED_DEPOSIT = new Set(['HELD', 'SETTLING', 'REFUNDED', 'FORFEITED']);

async function detailOf(ctx: Ctx, b: Booking, audience: 'ADMIN' | 'RESIDENT') {
  const societyId = societyIdOf(ctx);
  const amenity = await Amenity.findOne({
    where: { id: b.amenityId, societyId },
    paranoid: false,
    attributes: ['id', 'name', 'locationNodeId'],
  });
  const labels = await unitLabels(societyId, [b.unitId]);
  const people = await userNames([b.bookedByUserId]);
  let invoice: { id: number; invoiceNo: string; totalPaise: number; outstandingPaise: number } | null = null;
  if (b.chargeInvoiceId) {
    const inv = await amenityPorts().money.getInvoice(societyId, Number(b.chargeInvoiceId));
    if (inv)
      invoice = {
        id: Number(inv.id),
        invoiceNo: inv.invoiceNo,
        totalPaise: n(inv.totalPaise),
        outstandingPaise: n(inv.outstandingPaise),
      };
  }
  const approval = b.approvalRequestId ? await publicStatus(societyId, APPROVAL_TYPE, b.id) : null;
  const log = await AuditLog.findAll({
    where: { societyId, entityType: ENTITY.booking, entityId: String(b.id) },
    order: [
      ['createdAt', 'ASC'],
      ['id', 'ASC'],
    ], // oldest first; the id settles rows of the same instant (the drawer shows minutes)
    attributes: ['action', 'actorName', 'reason', 'createdAt'],
  });
  const settings = await amenitySettings(societyId);
  const at = now();
  const out: Record<string, unknown> = {
    ...plainBooking(b),
    amenity: { id: b.amenityId, name: amenity?.name ?? '' },
    unit: b.unitId ? { id: b.unitId, label: labels.get(b.unitId) ?? '' } : null,
    bookedBy: { id: b.bookedByUserId, name: people.get(b.bookedByUserId) ?? '' },
    invoice,
    deposit: b.depositId
      ? {
          id: Number(b.depositId),
          status: b.depositStatus,
          receivedPaise: RECEIVED_DEPOSIT.has(b.depositStatus) ? n(b.depositPaise) : 0,
        }
      : null,
    approval: approval ? { status: approval.status, statusLabel: approval.statusLabel } : null,
    timeline: log.map(l => ({
      at: iso(l.createdAt ?? null),
      label: timelineLabel(l.action),
      byName: l.actorName,
      note: l.reason,
    })),
  };
  // damage with its photos (8.16; section 13: the flat's residents and `amenities.bookings.view`, both checked by the caller)
  out.damage =
    b.damageStatus !== 'NONE'
      ? {
          status: b.damageStatus,
          proposedPaise: n(b.damageProposedPaise),
          note: b.damageNote ?? null,
          photos: await damagePhotos(b.id),
        }
      : null;
  if (audience === 'ADMIN') {
    const perms = ctx.permissions ?? new Set<string>();
    const all = allowedActions(
      {
        status: b.status,
        startAt: b.startAt,
        endAt: b.endAt,
        depositStatus: b.depositStatus,
        depositSettleRequestedAt: b.depositSettleRequestedAt ?? null,
        damageStatus: b.damageStatus,
      },
      at,
      settings,
    );
    out.allowedActions = all.filter((a: BookingAction) =>
      a === 'DECIDE_DAMAGE'
        ? perms.has(PERM.bookingsApprove) && ctx.user?.id !== b.damageRecordedByUserId
        : perms.has(PERM.bookingsEdit),
    );
    return out;
  }
  // resident extras (8.11)
  const showToken = (b.status === 'CONFIRMED' || b.status === 'CHECKED_IN') && !ctx.supportGrant;
  out.checkInToken = showToken ? (b.checkInToken ?? null) : null;
  out.payable =
    b.status === 'HELD' && b.holdReason === 'PAYMENT'
      ? {
          amountPaise:
            (b.chargeInvoiceId
              ? n(b.chargeTotalPaise)
              : n(b.feePaise) + n(b.priceSnapshot?.gstEstimatePaise)) +
            (b.depositStatus === 'HELD' ? 0 : n(b.depositPaise)),
          holdExpiresAt: iso(b.holdExpiresAt ?? null),
        }
      : null;
  let refundPreview: { refundPct: string; creditPaise: number } | null = null;
  try {
    const plan = cancelPlan({
      status: b.status,
      source: 'RESIDENT',
      tiers: b.priceSnapshot?.cancellationTiers ?? [],
      cancelCutoffMinutes: n(b.priceSnapshot?.cancelCutoffMinutes),
      startAt: b.startAt,
      endAt: b.endAt,
      now: at,
    });
    refundPreview = {
      refundPct: plan.refundPct,
      creditPaise: b.chargeInvoiceId ? creditPreview(n(b.chargeTotalPaise), plan.refundPct) : 0,
    };
  } catch {
    // not cancellable now (state or cut-off): no preview
  }
  out.refundPreview = refundPreview;
  return out;
}

export async function adminBookingDetail(ctx: Ctx, id: number) {
  const societyId = societyIdOf(ctx);
  const b = await Booking.findOne({ where: { id, societyId } });
  if (!b) throw bookingNotFound();
  return detailOf(ctx, await syncIfHeld(ctx, b), 'ADMIN');
}

// ------------------------------------------------------------------ 8.11 resident
/** A booking of one of the caller's flats; another flat's or society's id is `404 BOOKING_NOT_FOUND`. */
export async function myBooking(ctx: Ctx, id: number): Promise<Booking> {
  const societyId = societyIdOf(ctx);
  const unitIds = ctx.unitIds ?? [];
  if (!unitIds.length) throw bookingNotFound();
  const b = await Booking.findOne({ where: { id, societyId, unitId: { [Op.in]: unitIds } } });
  if (!b) throw bookingNotFound();
  return b;
}

export async function myBookingDetail(ctx: Ctx, id: number) {
  return detailOf(ctx, await syncIfHeld(ctx, await myBooking(ctx, id)), 'RESIDENT');
}

export async function listMyBookings(
  ctx: Ctx,
  q: MeListQuery,
): Promise<{ data: BookingDto[]; pagination: PageMeta }> {
  const societyId = societyIdOf(ctx);
  const mine = ctx.unitIds ?? [];
  if (q.unitId && !mine.includes(q.unitId)) throw new NotFoundError(ERR.unitNotFound, 'Flat not found');
  const unitIds = q.unitId ? [q.unitId] : mine;
  if (!unitIds.length) return { data: [], pagination: pageMeta(q.page, q.limit, 0) };
  const at = now();
  const scope: WhereOptions =
    q.scope === 'UPCOMING'
      ? {
          [Op.or]: [
            { status: 'WAITLISTED' },
            { status: { [Op.notIn]: [...FINAL_STATUSES, 'WAITLISTED'] }, endAt: { [Op.gt]: at } },
          ],
        }
      : {
          status: { [Op.ne]: 'WAITLISTED' },
          [Op.or]: [{ status: { [Op.in]: [...FINAL_STATUSES] } }, { endAt: { [Op.lte]: at } }],
        };
  const dir = q.scope === 'UPCOMING' ? 'ASC' : 'DESC';
  const { rows, count } = await Booking.findAndCountAll({
    where: { [Op.and]: [{ societyId, unitId: { [Op.in]: unitIds } }, scope] },
    order: [
      ['startAt', dir],
      ['id', dir],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  const synced = await syncRows(ctx, rows);
  return { data: await bookingDtos(societyId, synced), pagination: pageMeta(q.page, q.limit, count) };
}

// ------------------------------------------------------------------ 8.20 ICS
const icsText = (s: string): string =>
  s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
const icsTime = (d: Date): string =>
  d
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
/** RFC 5545 line folding at 75 octets (continuation lines start with a space). */
function fold(line: string): string {
  const out: string[] = [];
  let rest = line;
  while (Buffer.byteLength(rest) > 75) {
    let cut = 75;
    while (Buffer.byteLength(rest.slice(0, cut)) > 75) cut -= 1;
    out.push(rest.slice(0, cut));
    rest = ` ${rest.slice(cut)}`;
  }
  out.push(rest);
  return out.join('\r\n');
}

export async function bookingIcs(ctx: Ctx, id: number): Promise<{ ics: string; filename: string }> {
  const b = await myBooking(ctx, id);
  if (b.status !== 'CONFIRMED' && b.status !== 'CHECKED_IN')
    throw invalidState('booking', b.status, 'CALENDAR');
  const societyId = societyIdOf(ctx);
  const a = await Amenity.findOne({ where: { id: b.amenityId, societyId }, paranoid: false });
  let where = '';
  if (a?.locationNodeId) {
    try {
      where = (await locations.get(societyId, a.locationNodeId))?.pathLabel ?? '';
    } catch {
      where = '';
    }
  }
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//SocietyApp//Amenities//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:booking-${b.id}@societyapp.in`,
    `DTSTAMP:${icsTime(now())}`,
    `DTSTART:${icsTime(b.startAt)}`,
    `DTEND:${icsTime(b.endAt)}`,
    `SUMMARY:${icsText(`${a?.name ?? 'Amenity'} · ${ctx.society?.name ?? ''}`)}`,
    ...(where ? [`LOCATION:${icsText(where)}`] : []),
    `DESCRIPTION:${icsText(`${b.bookingNo} · ${b.slotLabel}`)}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ];
  return { ics: `${lines.map(fold).join('\r\n')}\r\n`, filename: `booking-${b.id}.ics` };
}
