import { Router } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { ok } from '../../utils/response';
import { ENT, PERM } from './governance.constants';
import { feature, h, society } from './governance.http';
import { empty } from './governance.validation';
import * as hs from './governance.home.service';

/** Part 22.5 route: resident governance home (8.8). */
export const governanceHomeRoutes = Router();

governanceHomeRoutes.get(
  '/me/governance/home',
  society(),
  can(PERM.residentView),
  feature(ENT.timeline, 'read'),
  validate({ query: empty }),
  h(async (req, res) => ok(res, await hs.governanceHome(req.ctx))),
);
