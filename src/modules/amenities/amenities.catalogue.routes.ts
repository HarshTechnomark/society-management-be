import { Router, type Request, type RequestHandler, type Response } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requireFeature as feature } from '../../middlewares/entitlement.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { created, noContent, ok, okList } from '../../utils/response';
import { ENT, PERM } from './amenities.constants';
import { catalogueSchemas as s } from './amenities.catalogue.validation';
import {
  createAmenity,
  deleteAmenity,
  getAmenity,
  listAmenities,
  listMyAmenities,
  patchAmenity,
  putRules,
  setAmenityStatus,
} from './amenities.catalogue.service';
import { availability, calendar } from './amenities.availability.service';
import { createBlackout, deleteBlackout, listBlackouts, patchBlackout } from './amenities.blackouts.service';

/**
 * Part 18.1 routes (spec 8.1 to 8.7, 8.19). Order on a route: society marker, permission, entitlement, validate, idempotency.
 * Fixed paths (`/amenities/blackouts`, `/amenities/calendar`) come BEFORE `/amenities/:id`.
 */
const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
const v = (req: Request) => req.valid as { params: any; query: any; body: any };

const c = {
  list: h(async (req, res) => {
    const r = await listAmenities(req.ctx, v(req).query);
    return okList(res, r.items, r.pagination);
  }),
  create: h(async (req, res) => created(res, await createAmenity(req.ctx, v(req).body), 'Amenity created')),
  detail: h(async (req, res) => ok(res, await getAmenity(req.ctx, v(req).params.id))),
  patch: h(async (req, res) => ok(res, await patchAmenity(req.ctx, v(req).params.id, v(req).body), 'Saved')),
  rules: h(async (req, res) =>
    ok(res, await putRules(req.ctx, v(req).params.id, v(req).body), 'Rules saved'),
  ),
  status: h(async (req, res) => {
    const r = await setAmenityStatus(req.ctx, v(req).params.id, v(req).body);
    return ok(res, r, r.status === 'ACTIVE' ? 'Amenity activated' : 'Amenity deactivated');
  }),
  remove: h(async (req, res) => {
    await deleteAmenity(req.ctx, v(req).params.id, v(req).body.version);
    return noContent(res);
  }),
  adminAvailability: h(async (req, res) =>
    ok(res, await availability(req.ctx, v(req).params.id, v(req).query, true)),
  ),
  meAvailability: h(async (req, res) =>
    ok(res, await availability(req.ctx, v(req).params.id, v(req).query, false)),
  ),
  meList: h(async (req, res) => ok(res, (await listMyAmenities(req.ctx, v(req).query)).items)),
  calendar: h(async (req, res) => ok(res, await calendar(req.ctx, v(req).query))),
  blackouts: h(async (req, res) => {
    const r = await listBlackouts(req.ctx, v(req).query);
    return okList(res, r.items, r.pagination);
  }),
  blackoutCreate: h(async (req, res) => {
    const r = await createBlackout(req.ctx, v(req).body);
    return created(
      res,
      r,
      r.overlappingBookings
        ? `Blackout added; ${r.overlappingBookings} booking(s) overlap`
        : 'Blackout added',
    );
  }),
  blackoutPatch: h(async (req, res) =>
    ok(res, await patchBlackout(req.ctx, v(req).params.id, v(req).body), 'Saved'),
  ),
  blackoutDelete: h(async (req, res) => {
    await deleteBlackout(req.ctx, v(req).params.id, v(req).body.version);
    return noContent(res);
  }),
};

export const amenitiesCatalogueRoutes = Router();
const r = amenitiesCatalogueRoutes;
const society = () => societyMiddleware();
const read = { mode: 'read' } as const;

// ------------------------------------------------------------------ fixed paths first
r.get(
  '/amenities/blackouts',
  society(),
  can(PERM.amenitiesView),
  feature(ENT.blackouts, read),
  validate({ query: s.blackoutList }),
  c.blackouts,
);
r.post(
  '/amenities/blackouts',
  society(),
  can(PERM.amenitiesEdit),
  feature(ENT.blackouts),
  validate({ body: s.blackoutCreate }),
  idempotency(),
  c.blackoutCreate,
);
r.patch(
  '/amenities/blackouts/:id',
  society(),
  can(PERM.amenitiesEdit),
  feature(ENT.blackouts),
  validate({ params: s.idParam, body: s.blackoutPatch }),
  c.blackoutPatch,
);
r.delete(
  '/amenities/blackouts/:id',
  society(),
  can(PERM.amenitiesEdit),
  feature(ENT.blackouts),
  validate({ params: s.idParam, body: s.version }),
  c.blackoutDelete,
);
r.get(
  '/amenities/calendar',
  society(),
  can(PERM.bookingsView),
  feature(ENT.catalogue, read),
  validate({ query: s.calendar }),
  c.calendar,
);

// ------------------------------------------------------------------ catalogue
r.get(
  '/amenities',
  society(),
  can(PERM.amenitiesView),
  feature(ENT.catalogue, read),
  validate({ query: s.list }),
  c.list,
);
r.post(
  '/amenities',
  society(),
  can(PERM.amenitiesCreate),
  feature(ENT.catalogue),
  validate({ body: s.create }),
  idempotency(),
  c.create,
);
r.get(
  '/amenities/:id',
  society(),
  can(PERM.amenitiesView),
  feature(ENT.catalogue, read),
  validate({ params: s.idParam }),
  c.detail,
);
r.patch(
  '/amenities/:id',
  society(),
  can(PERM.amenitiesEdit),
  feature(ENT.catalogue),
  validate({ params: s.idParam, body: s.patch }),
  c.patch,
);
r.delete(
  '/amenities/:id',
  society(),
  can(PERM.amenitiesDelete),
  feature(ENT.catalogue),
  validate({ params: s.idParam, body: s.version }),
  c.remove,
);
r.put(
  '/amenities/:id/rules',
  society(),
  can(PERM.amenitiesEdit),
  feature(ENT.catalogue),
  validate({ params: s.idParam, body: s.rules }),
  c.rules,
);
r.post(
  '/amenities/:id/status',
  society(),
  can(PERM.amenitiesEdit),
  feature(ENT.catalogue),
  validate({ params: s.idParam, body: s.status }),
  c.status,
);
r.get(
  '/amenities/:id/availability',
  society(),
  can(PERM.amenitiesView),
  feature(ENT.catalogue, read),
  validate({ params: s.idParam, query: s.adminAvailability }),
  c.adminAvailability,
);

// ------------------------------------------------------------------ resident
r.get(
  '/me/amenities',
  society(),
  can(PERM.residentView),
  feature(ENT.catalogue, read),
  validate({ query: s.meList }),
  c.meList,
);
r.get(
  '/me/amenities/:id/availability',
  society(),
  can(PERM.residentView),
  feature(ENT.catalogue, read),
  validate({ params: s.idParam, query: s.availability }),
  c.meAvailability,
);
