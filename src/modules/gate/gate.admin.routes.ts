import { Router, type Request, type RequestHandler, type Response } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { rateLimit } from '../../middlewares/rateLimit.middleware';
import { requireFeature } from '../../middlewares/entitlement.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { created, ok, okList } from '../../utils/response';
import { routeMeta } from '../societies/societies.guard';
import { ENT, PERM } from './gate.constants';
import { adminSchemas as s } from './gate.admin.validation';
import {
  adminExit,
  entryPhotoUrl,
  exportEntries,
  getEntry,
  listEntries,
  revealEntryMobile,
} from './gate.admin.entries';
import {
  cancelAdminPass,
  createAdminPass,
  listAdminDeliveries,
  listAdminPasses,
  returnAdminDelivery,
} from './gate.admin.passes';
import { addBlacklist, listBlacklist, patchBlacklist, removeBlacklist } from './gate.admin.blacklist';
import { visitorSummary } from './gate.admin.summary';

/**
 * Admin routes of part 17.3 (8.1 admin table, 8.11, 8.10 admin rows, 8.7.4 admin rows). Fixed paths (`summary`, `entries/export`) come before `:id`.
 * The admin exit stays open in a SUSPENDED society (BR-17-61); photo links carry `noSupportAccess` (section 13).
 */
export const gateAdminRoutes = Router();
const r = gateAdminRoutes;
const society = () => societyMiddleware();
const feature = (k: string, read = false) =>
  requireFeature(k as Parameters<typeof requireFeature>[0], read ? { mode: 'read' } : {});
const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
const v = (req: Request) => req.valid;

r.get(
  '/visitors/summary',
  society(),
  can(PERM.visitorsView),
  feature(ENT.gateDashboard, true),
  h(async (req, res) => ok(res, await visitorSummary(req.ctx))),
);

// ---- visitor log
r.get(
  '/visitors/entries',
  society(),
  can(PERM.visitorsView),
  feature(ENT.typesPurpose, true),
  validate({ query: s.entries }),
  h(async (req, res) => {
    const x = await listEntries(req.ctx, v(req).query);
    return okList(res, x.items, x.pagination);
  }),
);
r.get(
  '/visitors/entries/export',
  society(),
  can(PERM.visitorsExport),
  feature(ENT.typesPurpose, true),
  validate({ query: s.exportQuery }),
  rateLimit({
    name: 'gate-visitor-export',
    limit: 10,
    windowSeconds: 3600,
    key: req => String(req.ctx.user?.id),
  }),
  h(async (req, res) => {
    const x = await exportEntries(req.ctx, v(req).query);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${x.filename}"`);
    return res.status(200).send(x.csv);
  }),
);
r.get(
  '/visitors/entries/:id',
  society(),
  can(PERM.visitorsView),
  feature(ENT.typesPurpose, true),
  validate({ params: s.idParam }),
  h(async (req, res) => ok(res, await getEntry(req.ctx, v(req).params.id))),
);
r.get(
  '/visitors/entries/:id/photo-url',
  routeMeta({ noSupportAccess: true }),
  society(),
  can(PERM.visitorsView),
  feature(ENT.typesPurpose, true),
  validate({ params: s.idParam }),
  h(async (req, res) => ok(res, await entryPhotoUrl(req.ctx, v(req).params.id))),
);
// spec 11.1 / BR-17-59: list and detail carry the masked mobile; "Show number" reveals it here (contacts permission, audited as module 09 does)
r.get(
  '/visitors/entries/:id/mobile',
  routeMeta({ noSupportAccess: true }),
  society(),
  can(PERM.visitorsView),
  can(PERM.contactsView),
  feature(ENT.typesPurpose, true),
  validate({ params: s.idParam }),
  h(async (req, res) => ok(res, await revealEntryMobile(req.ctx, v(req).params.id))),
);
r.post(
  '/visitors/entries/:id/exit',
  routeMeta({ suspended: 'allow' }),
  society(),
  can(PERM.visitorsEdit),
  feature(ENT.walkIn),
  validate({ params: s.idParam, body: s.exit }),
  h(async (req, res) => ok(res, await adminExit(req.ctx, v(req).params.id, v(req).body), 'Marked as exited')),
);

// ---- passes
r.get(
  '/visitors/passes',
  society(),
  can(PERM.visitorsView),
  feature(ENT.preApproved, true),
  validate({ query: s.passes }),
  h(async (req, res) => {
    const x = await listAdminPasses(req.ctx, v(req).query);
    return okList(res, x.items, x.pagination);
  }),
);
r.post(
  '/visitors/passes',
  society(),
  can(PERM.visitorsEdit),
  feature(ENT.preApproved),
  validate({ body: s.createPass }),
  idempotency(),
  h(async (req, res) => created(res, await createAdminPass(req.ctx, v(req).body), 'Pass created')),
);
r.post(
  '/visitors/passes/:id/cancel',
  society(),
  can(PERM.visitorsEdit),
  validate({ params: s.idParam, body: s.cancelPass }),
  h(async (req, res) =>
    ok(res, await cancelAdminPass(req.ctx, v(req).params.id, v(req).body), 'Pass cancelled'),
  ),
);

// ---- parcel register
r.get(
  '/visitors/deliveries',
  society(),
  can(PERM.visitorsView),
  feature(ENT.parcels, true),
  validate({ query: s.deliveries }),
  h(async (req, res) => {
    const x = await listAdminDeliveries(req.ctx, v(req).query);
    return okList(res, x.items, x.pagination);
  }),
);
r.post(
  '/visitors/deliveries/:id/return',
  society(),
  can(PERM.visitorsEdit),
  feature(ENT.parcels),
  validate({ params: s.idParam, body: s.returnDelivery }),
  h(async (req, res) =>
    ok(res, await returnAdminDelivery(req.ctx, v(req).params.id, v(req).body), 'Returned to the courier'),
  ),
);

// ---- blacklist
r.get(
  '/visitors/blacklist',
  society(),
  can(PERM.visitorsView),
  feature(ENT.blacklist, true),
  validate({ query: s.blacklist }),
  h(async (req, res) => {
    const x = await listBlacklist(req.ctx, v(req).query);
    return okList(res, x.items, x.pagination);
  }),
);
r.post(
  '/visitors/blacklist',
  society(),
  can(PERM.visitorsEdit),
  feature(ENT.blacklist),
  validate({ body: s.addBlacklist }),
  idempotency(),
  h(async (req, res) => created(res, await addBlacklist(req.ctx, v(req).body), 'Added to the blacklist')),
);
r.patch(
  '/visitors/blacklist/:id',
  society(),
  can(PERM.visitorsEdit),
  feature(ENT.blacklist),
  validate({ params: s.idParam, body: s.patchBlacklist }),
  h(async (req, res) => ok(res, await patchBlacklist(req.ctx, v(req).params.id, v(req).body), 'Saved')),
);
r.post(
  '/visitors/blacklist/:id/remove',
  society(),
  can(PERM.visitorsEdit),
  validate({ params: s.idParam, body: s.removeBlacklist }),
  h(async (req, res) => ok(res, await removeBlacklist(req.ctx, v(req).params.id, v(req).body), 'Removed')),
);
