import { Router } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { requireFeature as feature } from '../../middlewares/entitlement.middleware';
import { societyMiddleware } from '../../middlewares/society.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { ENT, PERM } from './amenities.constants';
import { readsController as c } from './amenities.reads.controller';
import { summaryQuery } from './amenities.reads.validation';

/** Part 18.3 report route (8.18). Mount it in `app.ts` BEFORE part 18.1's catalogue router (its `/amenities/:id` would catch `reports`). */
export const amenitiesReportsRoutes = Router();
amenitiesReportsRoutes.get(
  '/amenities/reports/summary',
  societyMiddleware(),
  can(PERM.bookingsView),
  feature(ENT.revenueReport, { mode: 'read' }),
  validate({ query: summaryQuery }),
  c.summary,
);
