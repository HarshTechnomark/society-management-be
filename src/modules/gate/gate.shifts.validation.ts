import { z } from 'zod';
import { HANDOVER_CHECKLIST_KEYS, SHIFT_STATUSES } from './gate.constants';
import {
  clientEventId,
  idParamOf,
  isoWithOffset,
  page,
  rangeRefine,
  text,
  version,
} from './gate.devices.validation';

/** Zod schemas of 8.4 (gate shifts) and 8.13.3 (admin roster). Secrets: `pin`, `confirmPin`. */
const pin = z.string().regex(/^\d{4}$/, 'Exactly 4 digits');
const userId = z.number().int().positive();
const gateNodeId = z.number().int().positive();
const iso = z.iso.datetime({ offset: true });
const checklist = z
  .object(
    Object.fromEntries(HANDOVER_CHECKLIST_KEYS.map(k => [k, z.boolean().optional()])) as Record<
      (typeof HANDOVER_CHECKLIST_KEYS)[number],
      z.ZodOptional<z.ZodBoolean>
    >,
  )
  .strict();
const shiftItem = z
  .object({
    guardUserId: userId,
    gateNodeId: gateNodeId.nullable().optional(),
    plannedStart: iso,
    plannedEnd: iso,
  })
  .strict();

export const shiftSchemas = {
  idParam: idParamOf(),
  shiftIdParam: idParamOf('shiftId'),
  pin: z
    .object({ pin, confirmPin: pin })
    .strict()
    .refine(b => b.pin === b.confirmPin, { path: ['confirmPin'], message: 'The PINs do not match' }),
  login: z
    .object({
      userId,
      pin,
      gateNodeId: gateNodeId.optional(),
      takeOver: z.boolean().default(false),
      language: z.enum(['en', 'hi', 'mr', 'gu', 'ta', 'te', 'kn', 'bn']).optional(),
    })
    .strict(),
  end: z
    .object({
      checklist,
      note: z.string().trim().max(1000).optional(),
      handoverToUserId: userId.optional(),
      clientEventId: clientEventId.optional(),
      deviceRecordedAt: isoWithOffset.optional(),
    })
    .strict(),
  acknowledge: z.object({ note: z.string().trim().max(300).optional() }).strict(),
  list: z
    .object({
      from: iso.optional(),
      to: iso.optional(),
      guardUserId: z.coerce.number().int().positive().optional(),
      gateNodeId: z.coerce.number().int().positive().optional(),
      status: z.enum(SHIFT_STATUSES).optional(),
      sortBy: z.enum(['plannedStart']).default('plannedStart'),
      sortOrder: z.enum(['asc', 'desc']).default('asc'),
      ...page,
    })
    .strict()
    .superRefine(rangeRefine(31)),
  create: z.object({ shifts: z.array(shiftItem).min(1).max(100) }).strict(),
  update: z
    .object({
      gateNodeId: gateNodeId.nullable().optional(),
      plannedStart: iso.optional(),
      plannedEnd: iso.optional(),
      version,
    })
    .strict(),
  reason: z.object({ reason: text(3, 200), version }).strict(),
};
