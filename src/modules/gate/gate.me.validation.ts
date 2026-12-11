import { z } from 'zod';
import { DELIVERY_STATUSES, PASS_STATUSES, PASS_TYPES } from './gate.constants';
import {
  dateish,
  idParam,
  limit,
  many,
  page,
  passBodyRules,
  passBodyShape,
  sortOrder,
  text,
  version,
} from './gate.admin.validation';
import { ENTRY_STATUSES } from './gate.constants';

/** Zod schemas of the resident routes of part 17.3 (8.10, 8.7.4). */
export const meSchemas = {
  idParam,
  /** `GET /public/passes/:token`: the signed QR token of the share link. */
  publicPassParam: z
    .object({
      token: z
        .string()
        .min(40)
        .max(400)
        .regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/, 'Not a pass link'),
    })
    .strict(),
  visitors: z
    .object({
      unitId: z.coerce.number().int().positive().optional(),
      status: many(ENTRY_STATUSES).optional(),
      from: dateish.optional(),
      to: dateish.optional(),
      sortBy: z.enum(['createdAt']).default('createdAt'),
      sortOrder,
      page,
      limit,
    })
    .strict(),
  approve: z.object({}).strict(),
  deny: z.object({ reason: text(0, 200).optional() }).strict(),
  passes: z
    .object({
      unitId: z.coerce.number().int().positive().optional(),
      status: z.enum(PASS_STATUSES).default('ACTIVE'),
      passType: z.enum(PASS_TYPES).optional(),
      sortBy: z.enum(['createdAt']).default('createdAt'),
      sortOrder,
      page,
      limit,
    })
    .strict(),
  createPass: z
    .object(passBodyShape)
    .strict()
    .superRefine((v, c) => passBodyRules(v, c, false)),
  cancelPass: z.object({ reason: text(0, 200).optional(), version }).strict(),
  regenerate: z.object({ version }).strict(),
  deliveries: z
    .object({
      status: z.enum(DELIVERY_STATUSES).default('AT_GATE'),
      unitId: z.coerce.number().int().positive().optional(),
      page,
      limit,
    })
    .strict(),
  allowHandover: z.object({ collectorName: text(2, 120) }).strict(),
};
