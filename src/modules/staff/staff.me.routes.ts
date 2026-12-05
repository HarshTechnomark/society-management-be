import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { rateLimit } from '../../middlewares/rateLimit.middleware';
import { requireFeature } from '../../middlewares/entitlement.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { created, noContent, ok } from '../../utils/response';
import { routeMeta } from '../societies/societies.guard';
import type { FeatureKey } from '../subscriptions/subscriptions.catalogue';
import { ENT, HELP_TYPES, LIMITS, PERM } from './staff.constants';
import * as svc from './staff.me.service';
import { HHMM } from './staff.time';

/**
 * Part 20.4 resident routes (8.19 – 8.22): `/me/domestic-help*`. Order: society, permission, plan (`read` on GET), validate, idempotency (the
 * "Idem" rows: add, absences). Every link is limited to `ctx.unitIds` in the service.
 */
export const staffMeRoutes = Router();
const r = staffMeRoutes;
const society = () => societyMiddleware();
const plan = (key: string, mode?: 'read') => requireFeature(key as FeatureKey, mode ? { mode } : undefined);
const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
// parsed by `validate` with the route's Zod schemas
const v = (req: Request) => req.valid as { params: any; query: any; body: any };

const idRe = /^[1-9]\d{0,19}$/;
const pid = z.string().regex(idRe, 'Not a valid id').transform(Number);
const linkParam = z.object({ linkId: pid }).strict();
const absenceParam = z.object({ absenceId: pid }).strict();
const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const time = z.string().regex(HHMM, 'Use HH:mm');
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const grace = z.number().int().min(LIMITS.graceMin).max(LIMITS.graceMax).nullable();
const linkFields = {
  workDaysMask: z.number().int().min(1).max(127),
  slot1From: time,
  slot1To: time,
  slot2From: time.nullable(),
  slot2To: time.nullable(),
  notifyOnEntry: z.boolean(),
  notifyOnExit: z.boolean(),
  absenceAlert: z.boolean(),
  absenceGraceMinutes: grace,
};
const boolish = z
  .enum(['true', 'false'])
  .transform(x => x === 'true')
  .optional();
const listQuery = z
  .object({
    unitId: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    includeEnded: boolish,
  })
  .strict();
const lookupBody = z.object({ mobile: z.string().trim().min(10).max(16) }).strict();
const addBody = z
  .object({
    unitId: id,
    domesticHelpId: id.optional(),
    newHelp: z
      .object({
        name: z.string().trim().min(LIMITS.nameMin).max(LIMITS.nameMax),
        mobile: z.string().trim().max(16).nullable().optional(),
        helpType: z.enum(HELP_TYPES),
        photoFileId: id.nullable().optional(),
      })
      .strict()
      .optional(),
    workDaysMask: linkFields.workDaysMask.optional(),
    slot1From: time,
    slot1To: time,
    slot2From: linkFields.slot2From.optional(),
    slot2To: linkFields.slot2To.optional(),
    notifyOnEntry: z.boolean().optional(),
    notifyOnExit: z.boolean().optional(),
    absenceAlert: z.boolean().optional(),
    absenceGraceMinutes: grace.optional(),
  })
  .strict();
const patchBody = z
  .object({
    workDaysMask: linkFields.workDaysMask.optional(),
    slot1From: time.optional(),
    slot1To: time.optional(),
    slot2From: linkFields.slot2From.optional(),
    slot2To: linkFields.slot2To.optional(),
    notifyOnEntry: z.boolean().optional(),
    notifyOnExit: z.boolean().optional(),
    absenceAlert: z.boolean().optional(),
    absenceGraceMinutes: grace.optional(),
    version: z.number().int().positive(),
  })
  .strict();
const versionBody = z.object({ version: z.number().int().positive() }).strict();
const visitsQuery = z.object({ fromDate: ymd, toDate: ymd }).strict();
const absenceBody = z
  .object({
    fromDate: ymd,
    toDate: ymd,
    reason: z.string().trim().max(LIMITS.reasonMax).nullable().optional(),
  })
  .strict();
const reviewBody = z
  .object({
    ratingStars: z.number().int().min(1).max(5),
    reviewText: z.string().max(LIMITS.reviewTextMax).nullable().optional(),
  })
  .strict();

r.get(
  '/me/domestic-help',
  society(),
  can(PERM.householdView),
  plan(ENT.multiFlatLinking, 'read'),
  validate({ query: listQuery }),
  h(async (req, res) => ok(res, await svc.listMyHelp(req.ctx, v(req).query))),
);
r.post(
  '/me/domestic-help/lookup',
  society(),
  can(PERM.householdCreate),
  plan(ENT.multiFlatLinking),
  validate({ body: lookupBody }),
  rateLimit({
    name: 'staff-me-lookup',
    limit: LIMITS.meLookupPerHour,
    windowSeconds: 3600,
    key: req => (req.ctx.user ? String(req.ctx.user.id) : null),
  }),
  h(async (req, res) => ok(res, await svc.lookupHelp(req.ctx, v(req).body.mobile))),
);
r.post(
  '/me/domestic-help',
  society(),
  can(PERM.householdCreate),
  plan(ENT.multiFlatLinking),
  validate({ body: addBody }),
  idempotency(),
  h(async (req, res) => created(res, await svc.addMyHelp(req.ctx, v(req).body))),
);
r.get(
  '/me/domestic-help/links/:linkId',
  society(),
  can(PERM.householdView),
  plan(ENT.multiFlatLinking, 'read'),
  validate({ params: linkParam }),
  h(async (req, res) => ok(res, await svc.myHelpDetail(req.ctx, v(req).params.linkId))),
);
r.patch(
  '/me/domestic-help/links/:linkId',
  society(),
  can(PERM.householdEdit),
  plan(ENT.multiFlatLinking),
  validate({ params: linkParam, body: patchBody }),
  h(async (req, res) => ok(res, await svc.patchMyLink(req.ctx, v(req).params.linkId, v(req).body))),
);
r.post(
  '/me/domestic-help/links/:linkId/end',
  society(),
  can(PERM.householdDelete),
  plan(ENT.multiFlatLinking),
  validate({ params: linkParam, body: versionBody }),
  h(async (req, res) => ok(res, await svc.endMyLink(req.ctx, v(req).params.linkId, v(req).body.version))),
);
r.get(
  '/me/domestic-help/links/:linkId/visits',
  society(),
  can(PERM.householdView),
  plan(ENT.residentVisibility, 'read'),
  validate({ params: linkParam, query: visitsQuery }),
  h(async (req, res) => ok(res, await svc.myLinkVisits(req.ctx, v(req).params.linkId, v(req).query))),
);
r.get(
  '/me/domestic-help/links/:linkId/credential',
  routeMeta({ noSupportAccess: true }),
  society(),
  can(PERM.householdView),
  plan(ENT.workerMaster, 'read'),
  validate({ params: linkParam }),
  h(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    return ok(res, await svc.myLinkCredential(req.ctx, v(req).params.linkId));
  }),
);
r.post(
  '/me/domestic-help/links/:linkId/absences',
  society(),
  can(PERM.householdEdit),
  plan(ENT.leaveIntimation),
  validate({ params: linkParam, body: absenceBody }),
  idempotency(),
  h(async (req, res) => created(res, await svc.addMyAbsence(req.ctx, v(req).params.linkId, v(req).body))),
);
r.delete(
  '/me/domestic-help/absences/:absenceId',
  society(),
  can(PERM.householdEdit),
  plan(ENT.leaveIntimation),
  validate({ params: absenceParam }),
  h(async (req, res) => {
    await svc.cancelMyAbsence(req.ctx, v(req).params.absenceId);
    return noContent(res);
  }),
);
r.put(
  '/me/domestic-help/links/:linkId/review',
  society(),
  can(PERM.householdEdit),
  plan(ENT.reviews),
  validate({ params: linkParam, body: reviewBody }),
  h(async (req, res) => ok(res, await svc.putMyReview(req.ctx, v(req).params.linkId, v(req).body))),
);
r.delete(
  '/me/domestic-help/links/:linkId/review',
  society(),
  can(PERM.householdEdit),
  plan(ENT.reviews),
  validate({ params: linkParam }),
  h(async (req, res) => {
    await svc.deleteMyReview(req.ctx, v(req).params.linkId);
    return noContent(res);
  }),
);
