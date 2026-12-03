import { z } from 'zod';
import { ALLOTMENT_STATUSES, LIMITS, VEHICLE_CLASSES } from './parking.constants';
import { ymd } from './parking.violations.validation';

export { idParam } from './parking.violations.validation';

/**
 * Part 19.3 Zod schemas of the guest parking routes (8.21, 8.24, 8.25). Bodies and queries are `.strict()`. The window rules
 * (`422 GUEST_WINDOW_INVALID`, including `hours` above `parking.guestSlotMaxHours`) and plate rules (`422 VEHICLE_NUMBER_INVALID`) stay in the
 * service.
 */
const idNum = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const qId = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const regNo = z.string().trim().min(LIMITS.regNoInputMin).max(LIMITS.regNoInputMax);
const guestName = z.string().trim().min(LIMITS.guestNameMin).max(LIMITS.guestNameMax);
const instant = z.iso
  .datetime({ offset: true, message: 'Use an ISO date and time' })
  .refine(v => !Number.isNaN(Date.parse(v)), 'Not a real time');
const statuses = z
  .union([z.string(), z.array(z.string())])
  .transform(v =>
    (Array.isArray(v) ? v : [v])
      .flatMap(s => s.split(','))
      .map(s => s.trim())
      .filter(Boolean),
  )
  .pipe(z.array(z.enum(ALLOTMENT_STATUSES)).min(1).max(ALLOTMENT_STATUSES.length));
const page = {
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
};
const order = (v: { from?: string; to?: string }, c: z.RefinementCtx) => {
  if (v.from && v.to && v.from > v.to)
    c.addIssue({ code: 'custom', path: ['from'], message: 'from must not be after to' });
};

export const guestSchemas = {
  /** 8.25 gate check-in. `vehicleClass` is an addition (README deviation): the guard picks car or two-wheeler. */
  checkIn: z
    .object({
      visitorEntryId: idNum,
      hostUnitId: idNum.nullable(),
      regNo,
      guestName,
      slotId: idNum.optional(),
      allotmentId: idNum.optional(),
      hours: z.number().int().optional(),
      vehicleClass: z.enum(VEHICLE_CLASSES).optional(),
    })
    .strict(),
  checkOut: z.object({ version: z.number().int().min(1).optional() }).strict(),
  /** 8.21 resident pre-booking. */
  book: z
    .object({
      unitId: idNum,
      guestName,
      regNo: regNo.optional(),
      vehicleClass: z.enum(VEHICLE_CLASSES).optional(),
      startsAt: instant,
      endsAt: instant,
    })
    .strict(),
  cancel: z.object({ version: z.number().int().min(1) }).strict(),
};

export const guestQueries = {
  admin: z
    .object({
      status: statuses.optional(),
      from: ymd.optional(),
      to: ymd.optional(),
      hostUnitId: qId.optional(),
      overstay: z
        .enum(['true', 'false'])
        .transform(v => v === 'true')
        .optional(),
      sortBy: z.enum(['guestStartsAt', 'guestEndsAt']).default('guestStartsAt'),
      sortOrder: z.enum(['asc', 'desc']).default('desc'),
      ...page,
    })
    .strict()
    .superRefine(order),
  mine: z
    .object({
      status: statuses.optional(),
      from: ymd.optional(),
      to: ymd.optional(),
      sortOrder: z.enum(['asc', 'desc']).default('asc'),
      ...page,
    })
    .strict()
    .superRefine(order),
  board: z.object({ vehicleClass: z.enum(VEHICLE_CLASSES).optional() }).strict(),
};
