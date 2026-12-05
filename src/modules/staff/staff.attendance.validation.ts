import { z } from 'zod';
import { EMPLOYER_TYPES, LIMITS, PERSON_TYPES, STAFF_CATEGORIES, VISIT_METHODS } from './staff.constants';
import {
  boolQ,
  emptyQuery,
  idNum,
  limit,
  month,
  page,
  qId,
  reason,
  sortOrder,
  version,
  ymd,
} from './staff.roster.validation';

/** Part 20.3 Zod schemas of the attendance register (8.17). Range length, times and overlap rules stay in the service. */
const instant = z
  .string()
  .datetime({ offset: true, message: 'Use an ISO date-time' })
  .transform(s => new Date(s));
const visitReason = reason(LIMITS.reasonMin, LIMITS.shortReasonMax);

export const attendanceSchemas = {
  manual: z
    .object({
      personType: z.enum(PERSON_TYPES),
      personId: idNum,
      inAt: instant,
      outAt: instant,
      inLocationNodeId: idNum.nullable().optional(),
      reason: visitReason,
    })
    .strict(),
  correct: z
    .object({ inAt: instant.optional(), outAt: instant.optional(), reason: visitReason, version })
    .strict()
    .refine(b => b.inAt !== undefined || b.outAt !== undefined, {
      message: 'Give inAt or outAt',
      path: ['inAt'],
    }),
  void: z.object({ reason: visitReason, version }).strict(),
  export: z
    .object({ month, format: z.enum(['CSV', 'XLSX']), includeVisits: z.boolean().default(false) })
    .strict(),
};
export type ManualVisitInput = z.infer<typeof attendanceSchemas.manual>;
export type CorrectVisitInput = z.infer<typeof attendanceSchemas.correct>;

export const attendanceQueries = {
  list: z
    .object({
      fromDate: ymd,
      toDate: ymd,
      personType: z.enum(PERSON_TYPES).optional(),
      staffId: qId.optional(),
      domesticHelpId: qId.optional(),
      method: z.enum(VISIT_METHODS).optional(),
      missingExit: boolQ.optional(),
      includeVoid: boolQ.default(false),
      sortBy: z.enum(['inAt']).default('inAt'),
      sortOrder,
      page,
      limit,
    })
    .strict(),
  inside: emptyQuery,
  summary: z
    .object({
      month,
      category: z.enum(STAFF_CATEGORIES).optional(),
      employerType: z.enum(EMPLOYER_TYPES).optional(),
      vendorId: qId.optional(),
    })
    .strict(),
};
export type VisitListQuery = z.infer<typeof attendanceQueries.list>;
export type SummaryQuery = z.infer<typeof attendanceQueries.summary>;
