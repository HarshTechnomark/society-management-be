import { Router } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { created, ok, okList } from '../../utils/response';
import { ENT, PERM } from './documents.constants';
import { feature, h, society, v } from './documents.http';
import * as c from './documents.validation';
import * as s from './documents.compliance.validation';
import * as cp from './documents.compliance.service';

/**
 * Part 23.5 routes: compliance templates, items, occurrences, summary (8.10).
 * Literal sub-paths come before `:id` siblings. Foundation: every handler answers `501 NOT_IMPLEMENTED` until the part fills its service.
 */
export const documentsComplianceRoutes = Router();
const r = documentsComplianceRoutes;

r.get(
  '/compliance/templates',
  society(),
  can(PERM.complianceView),
  feature(ENT.complianceTemplates, 'read'),
  validate({ query: c.empty }),
  h(async (req, res) => ok(res, await cp.listTemplates(req.ctx))),
);
r.get(
  '/compliance/items',
  society(),
  can(PERM.complianceView),
  feature(ENT.complianceCalendar, 'read'),
  validate({ query: s.itemList }),
  h(async (req, res) => {
    const out = await cp.listItems(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.post(
  '/compliance/items',
  society(),
  can(PERM.complianceCreate),
  feature(ENT.complianceCalendar),
  validate({ body: s.itemCreate }),
  idempotency(),
  h(async (req, res) => created(res, await cp.createItem(req.ctx, v(req).body), 'Compliance item created')),
);
r.get(
  '/compliance/items/:id',
  society(),
  can(PERM.complianceView),
  feature(ENT.complianceCalendar, 'read'),
  validate({ params: c.idParam }),
  h(async (req, res) => ok(res, await cp.itemDetail(req.ctx, v(req).params.id))),
);
r.patch(
  '/compliance/items/:id',
  society(),
  can(PERM.complianceEdit),
  feature(ENT.complianceCalendar),
  validate({ params: c.idParam, body: s.itemPatch }),
  h(async (req, res) =>
    ok(res, await cp.patchItem(req.ctx, v(req).params.id, v(req).body), 'Compliance item saved'),
  ),
);
r.post(
  '/compliance/items/:id/pause',
  society(),
  can(PERM.complianceEdit),
  feature(ENT.complianceCalendar),
  validate({ params: c.idParam, body: s.itemState }),
  h(async (req, res) => ok(res, await cp.pauseItem(req.ctx, v(req).params.id, v(req).body), 'Item paused')),
);
r.post(
  '/compliance/items/:id/resume',
  society(),
  can(PERM.complianceEdit),
  feature(ENT.complianceCalendar),
  validate({ params: c.idParam, body: s.itemState }),
  h(async (req, res) => ok(res, await cp.resumeItem(req.ctx, v(req).params.id, v(req).body), 'Item resumed')),
);
r.post(
  '/compliance/items/:id/close',
  society(),
  can(PERM.complianceEdit),
  feature(ENT.complianceCalendar),
  validate({ params: c.idParam, body: s.itemState }),
  h(async (req, res) => ok(res, await cp.closeItem(req.ctx, v(req).params.id, v(req).body), 'Item closed')),
);
r.get(
  '/compliance/occurrences',
  society(),
  can(PERM.complianceView),
  feature(ENT.complianceCalendar, 'read'),
  validate({ query: s.occurrenceList }),
  h(async (req, res) => {
    const out = await cp.listOccurrences(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.get(
  '/compliance/occurrences/:id',
  society(),
  can(PERM.complianceView),
  feature(ENT.complianceCalendar, 'read'),
  validate({ params: c.idParam }),
  h(async (req, res) => ok(res, await cp.occurrenceDetail(req.ctx, v(req).params.id))),
);
r.post(
  '/compliance/occurrences/:id/complete',
  society(),
  can(PERM.complianceEdit, PERM.complianceView),
  feature(ENT.complianceCalendar),
  validate({ params: c.idParam, body: s.occurrenceComplete }),
  idempotency(),
  h(async (req, res) =>
    ok(res, await cp.completeOccurrence(req.ctx, v(req).params.id, v(req).body), 'Marked complete'),
  ),
);
r.post(
  '/compliance/occurrences/:id/not-applicable',
  society(),
  can(PERM.complianceEdit),
  feature(ENT.complianceCalendar),
  validate({ params: c.idParam, body: s.occurrenceNotApplicable }),
  h(async (req, res) =>
    ok(res, await cp.markNotApplicable(req.ctx, v(req).params.id, v(req).body), 'Marked not applicable'),
  ),
);
r.get(
  '/compliance/summary',
  society(),
  can(PERM.complianceView),
  feature(ENT.complianceCalendar, 'read'),
  validate({ query: c.empty }),
  h(async (req, res) => ok(res, await cp.summary(req.ctx))),
);
