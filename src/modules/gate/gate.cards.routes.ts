import { Router, type Request, type RequestHandler, type Response } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requireFeature as feature } from '../../middlewares/entitlement.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { asyncHandler } from '../../utils/asyncHandler';
import { created, ok, okList } from '../../utils/response';
import { ENT, PERM } from './gate.constants';
import { gateDevice } from './gate.middleware';
import { societyIdOf } from './gate.shared';
import * as svc from './gate.cards.service';
import { cardSchemas as s } from './gate.cards.validation';

/** Part 17.4 access card routes (8.14.1, 8.14.2) and the gate lookup. Plan key `visitor.access_cards_and_key_register` (read mode on GET). */
export const gateCardRoutes = Router();
const r = gateCardRoutes;
const society = () => societyMiddleware();
const read = { mode: 'read' } as const;
const plan = () => feature(ENT.accessCards);
const h = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => asyncHandler(fn);
const v = (req: Request) => req.valid as { params: any; query: any; body: any };

r.get(
  '/security/access-cards',
  society(),
  can(PERM.cardsView),
  feature(ENT.accessCards, read),
  validate({ query: s.list }),
  h(async (req, res) => {
    const out = await svc.listCards(societyIdOf(req.ctx), v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.post(
  '/security/access-cards',
  society(),
  can(PERM.cardsCreate),
  plan(),
  validate({ body: s.create }),
  idempotency(),
  h(async (req, res) => created(res, await svc.issueCard(req.ctx, v(req).body), 'Card issued')),
);
r.get(
  '/security/access-cards/:id',
  society(),
  can(PERM.cardsView),
  feature(ENT.accessCards, read),
  validate({ params: s.idParam }),
  h(async (req, res) => ok(res, await svc.cardDetail(societyIdOf(req.ctx), v(req).params.id))),
);
for (const [path, perm, schema, fn, msg] of [
  ['block', PERM.cardsEdit, s.block, svc.blockCard, 'Card blocked'],
  ['unblock', PERM.cardsEdit, s.unblock, svc.unblockCard, 'Card unblocked'],
  ['return', PERM.cardsEdit, s.return, svc.returnCard, 'Card returned'],
  ['report-lost', PERM.cardsEdit, s.lost, svc.reportCardLost, 'Card marked lost'],
  ['cancel', PERM.cardsDelete, s.cancel, svc.cancelCard, 'Card cancelled'],
] as const)
  r.post(
    `/security/access-cards/:id/${path}`,
    society(),
    can(perm),
    plan(),
    validate({ params: s.idParam, body: schema }),
    h(async (req, res) => ok(res, await (fn as any)(req.ctx, v(req).params.id, v(req).body), msg)),
  );

r.get(
  '/gate/access-cards/lookup',
  society(),
  can(PERM.gateVisitorsView),
  gateDevice(),
  feature(ENT.accessCards, read),
  validate({ query: s.lookup }),
  h(async (req, res) => ok(res, await svc.lookupCard(societyIdOf(req.ctx), v(req).query))),
);
