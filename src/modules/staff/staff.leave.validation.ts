import { z } from 'zod';
import { LEAVE_STATUSES, LIMITS, PERSON_TYPES, STAFF_LEAVE_TYPES } from './staff.constants';
import {
  csv,
  idNum,
  limit,
  optText,
  page,
  qId,
  reason,
  sortOrder,
  version,
  ymd,
} from './staff.roster.validation';

/** Part 20.3 Zod schemas of leave (8.18 admin, 8.25 work app). Range, overlap and state rules stay in the service. */
const leaveBody = {
  leaveType: z.enum(STAFF_LEAVE_TYPES),
  fromDate: ymd,
  toDate: ymd,
  isHalfDay: z.boolean().default(false),
  reason: optText(LIMITS.reasonMax),
};
export const leaveSchemas = {
  create: z.object({ staffId: idNum, ...leaveBody, approveNow: z.boolean().default(false) }).strict(),
  workCreate: z.object(leaveBody).strict(),
  approve: z.object({ note: optText(LIMITS.reasonMax), version }).strict(),
  reject: z.object({ note: reason(LIMITS.reasonMin, LIMITS.reasonMax), version }).strict(),
  cancel: z.object({ reason: reason(LIMITS.reasonMin, LIMITS.reasonMax), version }).strict(),
  workCancel: z.object({ version }).strict(),
};
export type LeaveCreateInput = z.infer<typeof leaveSchemas.workCreate>;

export const leaveQueries = {
  list: z
    .object({
      leaveStatus: csv(LEAVE_STATUSES).optional(),
      staffId: qId.optional(),
      personType: z.enum(PERSON_TYPES).default('STAFF'),
      fromDate: ymd.optional(),
      toDate: ymd.optional(),
      sortBy: z.enum(['leaveFrom', 'createdAt']).default('leaveFrom'),
      sortOrder,
      page,
      limit,
    })
    .strict(),
  work: z.object({ page, limit }).strict(),
};
export type LeaveListQuery = z.infer<typeof leaveQueries.list>;
