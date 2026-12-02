import { z } from 'zod';
import {
  INCIDENT_CATEGORIES,
  INCIDENT_SOURCES,
  INCIDENT_STATUSES,
  LIMITS,
  SEVERITIES,
} from './gate.constants';
import { dateRange, gz } from './gate.sos.validation';

/** Zod schemas of part 17.4 incidents (8.9). */
const ids = (max: number) =>
  z
    .array(gz.posInt)
    .max(max)
    .refine(a => new Set(a).size === a.length, 'Duplicate ids');

const createBase = {
  title: gz.text(5, 150),
  category: z.enum(INCIDENT_CATEGORIES),
  severity: z.enum(SEVERITIES).optional(),
  description: gz.text(10, 4000),
  occurredAt: gz.iso,
  locationNodeId: gz.posInt.optional(),
  locationText: gz.text(0, 150).optional(),
  involvedUnitIds: ids(10).optional(),
  fileIds: ids(LIMITS.incidentFiles).optional(),
};
const place = (v: { locationNodeId?: number; locationText?: string }, c: z.RefinementCtx) => {
  if (!v.locationNodeId && !v.locationText)
    c.addIssue({ code: 'custom', path: ['locationText'], message: 'A place or a description is required' });
};

export const incidentSchemas = {
  idParam: gz.idParam,
  adminCreate: z
    .object({ ...createBase, clientEventId: gz.clientEventId.optional() })
    .strict()
    .superRefine(place),
  gateCreate: z
    .object({
      ...createBase,
      clientEventId: gz.clientEventId,
      deviceRecordedAt: gz.deviceRecordedAt.optional(),
    })
    .strict()
    .superRefine(place),
  patch: z
    .object({
      status: z.enum(INCIDENT_STATUSES).optional(),
      severity: z.enum(SEVERITIES).optional(),
      assignedToUserId: gz.posInt.nullable().optional(),
      actionNote: gz.text(5, 2000).optional(),
      closureNote: gz.text(5, 1000).optional(),
      helpdeskTicketId: gz.posInt.nullable().optional(),
      fileIds: ids(LIMITS.incidentFiles).optional(),
      version: gz.version,
    })
    .strict()
    .refine(v => Object.keys(v).some(k => k !== 'version'), {
      message: 'Nothing to change',
      path: ['status'],
    }),
  list: z
    .object({
      status: z.enum(INCIDENT_STATUSES).optional(),
      severity: z.enum(SEVERITIES).optional(),
      category: z.enum(INCIDENT_CATEGORIES).optional(),
      source: z.enum(INCIDENT_SOURCES).optional(),
      from: gz.ymd.optional(),
      to: gz.ymd.optional(),
      q: gz.text(1, 100).optional(),
      page: gz.page,
      limit: gz.limit,
      sortBy: z.enum(['occurredAt', 'severity']).default('occurredAt'),
      sortOrder: gz.sortOrder,
    })
    .strict()
    .superRefine(dateRange(366)),
};
