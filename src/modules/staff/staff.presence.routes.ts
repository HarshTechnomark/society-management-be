import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { validate } from '../../middlewares/validate.middleware';
import { requireFeature } from '../../middlewares/entitlement.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { created, ok } from '../../utils/response';
import { routeMeta } from '../societies/societies.guard';
import type { FeatureKey } from '../subscriptions/subscriptions.catalogue';
import { DIRECTIONS, ENT, PERM } from './staff.constants';
import { selfCheckIn } from './staff.presence.service';

/**
 * Part 20.4 staff app self check-in (8.25 `POST /work/staff/attendance`, BR-20-32, BR-20-33). Open while the society is SUSPENDED (BR-20-57);
 * idempotent by `clientEventId` (BR-20-29). The service resolves the caller's staff row first (`403 NOT_A_STAFF_MEMBER`).
 */
export const staffPresenceRoutes = Router();
const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);

const body = z
  .object({
    clientEventId: z
      .string()
      .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i, 'Must be a UUID v4')
      .transform(s => s.toLowerCase()),
    direction: z.enum(DIRECTIONS),
    checkinCode: z.string().min(1).max(120),
  })
  .strict();

staffPresenceRoutes.post(
  '/work/staff/attendance',
  routeMeta({ suspended: 'allow' }),
  societyMiddleware(),
  can(PERM.workAttendance),
  requireFeature(ENT.selfCheckIn as FeatureKey),
  validate({ body }),
  h(async (req, res) => {
    const out = await selfCheckIn(req.ctx, (req.valid as { body: z.infer<typeof body> }).body);
    return out.replayed ? ok(res, out, 'Already recorded') : created(res, out, 'Recorded');
  }),
);
