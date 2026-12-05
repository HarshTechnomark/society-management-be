import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { validate } from '../../middlewares/validate.middleware';
import { rateLimit } from '../../middlewares/rateLimit.middleware';
import { requireFeature } from '../../middlewares/entitlement.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { created, ok } from '../../utils/response';
import { gateDevice } from '../gate/gate.public';
import { routeMeta } from '../societies/societies.guard';
import type { FeatureKey } from '../subscriptions/subscriptions.catalogue';
import { DIRECTIONS, ENT, GATE_METHODS, LIMITS, PERSON_TYPES, PERM } from './staff.constants';
import {
  currentCheckinCode,
  insideNow,
  lookupPerson,
  recordGateEntry,
  searchPeople,
} from './staff.gate.service';

/**
 * Part 20.4 guard console routes (8.23, 8.24) under the module 17 guard session: society → permission → paired device → plan → validate →
 * rate limit (as module 19's gate routes). `POST /gate/staff/lookup` and `/entries` stay open while the society is SUSPENDED (BR-20-57).
 * Entries are idempotent by `clientEventId` (BR-20-29), not by the `Idempotency-Key` header.
 */
export const staffGateRoutes = Router();
const r = staffGateRoutes;
const gate = (feature: string, mode?: 'read'): RequestHandler[] => [
  societyMiddleware(),
  can(PERM.gateStaffEntry),
  gateDevice(),
  requireFeature(feature as FeatureKey, mode ? { mode } : undefined),
];
const perUser = (name: string, limit: number, windowSeconds: number) =>
  rateLimit({ name, limit, windowSeconds, key: req => (req.ctx.user ? String(req.ctx.user.id) : null) });
const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
// parsed by `validate` with the route's Zod schemas
const v = (req: Request) => req.valid as { query: any; body: any };

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const uuidV4 = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i, 'Must be a UUID v4');
const searchQuery = z
  .object({ q: z.string().trim().min(2).max(40), personType: z.enum(PERSON_TYPES).optional() })
  .strict();
const lookupBody = z
  .object({
    qrPayload: z.string().min(1).max(120).optional(),
    passcode: z
      .string()
      .regex(/^\d{6}$/, 'Six digits')
      .optional(),
  })
  .strict()
  .refine(b => (b.qrPayload === undefined) !== (b.passcode === undefined), {
    message: 'Send exactly one of qrPayload or passcode',
    path: ['qrPayload'],
  });
const entryBody = z
  .object({
    clientEventId: uuidV4,
    personType: z.enum(PERSON_TYPES),
    personId: id,
    method: z.enum(GATE_METHODS),
    direction: z.enum(DIRECTIONS),
    occurredAt: z.iso.datetime({ offset: true }).optional(),
    locationNodeId: id.optional(),
    overrideReason: z.string().trim().min(5).max(200).optional(),
  })
  .strict();
const checkinQuery = z
  .object({ locationNodeId: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional() })
  .strict();
const empty = z.object({}).strict();

r.get(
  '/gate/staff/search',
  ...gate(ENT.gateEntry, 'read'),
  validate({ query: searchQuery }),
  perUser('staff-gate-search', LIMITS.searchPerMinute, 60),
  h(async (req, res) => ok(res, await searchPeople(req.ctx, v(req).query.q, v(req).query.personType))),
);
r.post(
  '/gate/staff/lookup',
  routeMeta({ suspended: 'allow' }),
  ...gate(ENT.gateEntry, 'read'),
  validate({ body: lookupBody }),
  perUser('staff-gate-lookup', LIMITS.lookupPerMinute, 60),
  h(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    return ok(res, await lookupPerson(req.ctx, v(req).body), 'Found');
  }),
);
r.post(
  '/gate/staff/entries',
  routeMeta({ suspended: 'allow' }),
  ...gate(ENT.gateEntry),
  validate({ body: entryBody }),
  h(async (req, res) => {
    const out = await recordGateEntry(req.ctx, v(req).body);
    return out.replayed ? ok(res, out, 'Already recorded') : created(res, out, 'Recorded');
  }),
);
r.get(
  '/gate/staff/inside',
  ...gate(ENT.gateEntry, 'read'),
  validate({ query: empty }),
  h(async (req, res) => ok(res, await insideNow(req.ctx))),
);
r.get(
  '/gate/staff/checkin-code',
  ...gate(ENT.selfCheckIn, 'read'),
  validate({ query: checkinQuery }),
  perUser('staff-checkin-code', LIMITS.checkinCodePerHour, 3600),
  h(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    return ok(res, await currentCheckinCode(req.ctx));
  }),
);
