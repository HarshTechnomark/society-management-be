import { Router, type Request, type RequestHandler, type Response } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requireFeature as feature } from '../../middlewares/entitlement.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { ok, okList } from '../../utils/response';
import { routeMeta } from '../societies/societies.guard';
import { ENT, PERM } from './gate.constants';
import { gateDevice, siteOf, NO_SITE } from './gate.middleware';
import { societyIdOf } from './gate.shared';
import * as svc from './gate.keys.service';
import { keySchemas as s } from './gate.cards.validation';

/**
 * Part 17.4 key register routes (8.14.3). Gate issue and return are Allow (BR-17-61); issue is Idem on both sides. `GET /gate/keys` lists the keys
 * that are out (masked holder mobiles); the admin list unmasks them for holders of `residents.contacts.view`.
 */
export const gateKeyRoutes = Router();
const r = gateKeyRoutes;
const society = () => societyMiddleware();
const read = { mode: 'read' } as const;
const plan = () => feature(ENT.accessCards);
const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
const v = (req: Request) => req.valid as { params: any; query: any; body: any };
const issued = (res: Response, data: { duplicate: boolean }) =>
  ok(res, data, data.duplicate ? 'Already recorded' : 'Key issued', data.duplicate ? 200 : 201);

// ------------------------------------------------------------------ office
r.get(
  '/security/key-register',
  society(),
  can(PERM.cardsView),
  feature(ENT.accessCards, read),
  validate({ query: s.list }),
  h(async (req, res) => {
    const out = await svc.listKeys(societyIdOf(req.ctx), v(req).query, {
      unmasked: (req.ctx.permissions ?? new Set()).has(PERM.contactsView),
    });
    return okList(res, out.data, out.pagination);
  }),
);
r.post(
  '/security/key-register',
  society(),
  can(PERM.cardsCreate),
  plan(),
  validate({ body: s.adminIssue }),
  idempotency(),
  h(async (req, res) => issued(res, await svc.issueKeyTx(req.ctx, NO_SITE, v(req).body))),
);
r.post(
  '/security/key-register/:id/return',
  society(),
  can(PERM.cardsEdit),
  plan(),
  validate({ params: s.idParam, body: s.adminReturn }),
  h(async (req, res) =>
    ok(res, await svc.returnKeyTx(req.ctx, NO_SITE, v(req).params.id, v(req).body), 'Key returned'),
  ),
);
r.post(
  '/security/key-register/:id/report-lost',
  society(),
  can(PERM.cardsEdit),
  plan(),
  validate({ params: s.idParam, body: s.lost }),
  h(async (req, res) =>
    ok(res, await svc.reportKeyLost(req.ctx, v(req).params.id, v(req).body), 'Key marked lost'),
  ),
);

// ------------------------------------------------------------------ gate (paired device)
r.get(
  '/gate/keys',
  society(),
  can(PERM.gateVisitorsView),
  gateDevice(),
  feature(ENT.accessCards, read),
  validate({ query: s.list }),
  h(async (req, res) => {
    const out = await svc.listKeys(societyIdOf(req.ctx), v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.post(
  '/gate/keys/issue',
  routeMeta({ suspended: 'allow' }),
  society(),
  can(PERM.gateVisitorsEdit),
  gateDevice(),
  plan(),
  validate({ body: s.gateIssue }),
  idempotency(),
  h(async (req, res) => issued(res, await svc.issueKeyTx(req.ctx, siteOf(res), v(req).body))),
);
r.post(
  '/gate/keys/:id/return',
  routeMeta({ suspended: 'allow' }),
  society(),
  can(PERM.gateVisitorsEdit),
  gateDevice(),
  plan(),
  validate({ params: s.idParam, body: s.gateReturn }),
  h(async (req, res) =>
    ok(res, await svc.returnKeyTx(req.ctx, siteOf(res), v(req).params.id, v(req).body), 'Key returned'),
  ),
);
