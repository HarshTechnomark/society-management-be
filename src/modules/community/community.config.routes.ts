import { Router } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { ok } from '../../utils/response';
import { ENT, PERM } from './community.constants';
import { can, feature, h, society } from './community.http';
import { emptyQuery } from './community.validation';
import { getConfig } from './community.config.service';

/** Prep: `GET /community/config` (8.2). */
export const communityConfigRoutes = Router();

communityConfigRoutes.get(
  '/community/config',
  society(),
  can(PERM.view, PERM.postsView),
  feature(ENT.feed, 'read'),
  validate({ query: emptyQuery }),
  h(async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-cache');
    ok(res, await getConfig(req.ctx));
  }),
);
