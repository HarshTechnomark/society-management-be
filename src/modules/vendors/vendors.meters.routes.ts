import { Router } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { created, noContent, ok, okList } from '../../utils/response';
import { ENT, PERM } from './vendors.constants';
import { anyMeterFeature, feature, h, society, stepUp, v } from './vendors.http';
import * as ms from './vendors.meters.service';
import * as rs from './vendors.readings.service';
import * as s from './vendors.meters.validation';

/**
 * Part 21.5 routes: utility meters (8.0 rows 57–60), readings (rows 61–68; literal `/approve` and `/import` before `/:id`) and the resident view
 * (row 69). Meter and reading routes pass with either plan key (BR-21-60, `anyMeterFeature`).
 */
export const vendorsMeterRoutes = Router();
const r = vendorsMeterRoutes;

// ------------------------------------------------------------------ 8.8 meters
r.get(
  '/utility-meters',
  society(),
  can(PERM.assetsView),
  anyMeterFeature('read'),
  validate({ query: s.meterList }),
  h(async (req, res) => {
    const out = await ms.listMeters(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.post(
  '/utility-meters',
  society(),
  can(PERM.assetsCreate),
  anyMeterFeature(),
  validate({ body: s.meterCreate }),
  idempotency(),
  h(async (req, res) => created(res, await ms.createMeter(req.ctx, v(req).body), 'Meter added')),
);
r.get(
  '/utility-meters/:id',
  society(),
  can(PERM.assetsView),
  anyMeterFeature('read'),
  validate({ params: s.idParam }),
  h(async (req, res) => ok(res, await ms.meterDetail(req.ctx, v(req).params.id))),
);
r.patch(
  '/utility-meters/:id',
  society(),
  can(PERM.assetsEdit),
  anyMeterFeature(),
  validate({ params: s.idParam, body: s.meterPatch }),
  h(async (req, res) => ok(res, await ms.patchMeter(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/utility-meters/:id/replace',
  society(),
  can(PERM.assetsEdit),
  anyMeterFeature(),
  validate({ params: s.idParam, body: s.meterReplace }),
  idempotency(),
  h(async (req, res) =>
    created(res, await ms.replaceMeter(req.ctx, v(req).params.id, v(req).body), 'Meter replaced'),
  ),
);

// ------------------------------------------------------------------ 8.9 readings
r.get(
  '/utility-readings',
  society(),
  can(PERM.assetsView),
  anyMeterFeature('read'),
  validate({ query: s.readingList }),
  h(async (req, res) => {
    const out = await rs.listReadings(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.post(
  '/utility-readings',
  society(),
  can(PERM.assetsCreate),
  anyMeterFeature(),
  validate({ body: s.readingCreate }),
  idempotency(),
  h(async (req, res) => {
    const out = await rs.recordReadings(req.ctx, v(req).body);
    const n = out.readings.length;
    return created(res, out, `${n} reading${n === 1 ? '' : 's'} saved`);
  }),
);
r.post(
  '/utility-readings/approve',
  society(),
  can(PERM.assetsEdit),
  anyMeterFeature(),
  validate({ body: s.readingApprove }),
  h(async (req, res) => ok(res, await rs.approveReadings(req.ctx, v(req).body))),
);
r.post(
  '/utility-readings/import',
  society(),
  can(PERM.assetsCreate),
  anyMeterFeature(),
  validate({ body: s.readingImport }),
  idempotency(),
  h(async (req, res) =>
    ok(res, await rs.importReadings(req.ctx, v(req).body, req.get('idempotency-key') ?? null)),
  ),
);
r.patch(
  '/utility-readings/:id',
  society(),
  can(PERM.assetsEdit),
  anyMeterFeature(),
  validate({ params: s.idParam, body: s.readingPatch }),
  h(async (req, res) => ok(res, await rs.patchReading(req.ctx, v(req).params.id, v(req).body))),
);
r.delete(
  '/utility-readings/:id',
  society(),
  can(PERM.assetsEdit),
  anyMeterFeature(),
  validate({ params: s.idParam, body: s.versionOnly }),
  h(async (req, res) => {
    await rs.deleteReading(req.ctx, v(req).params.id, v(req).body.version);
    return noContent(res);
  }),
);
r.post(
  '/utility-readings/:id/reject',
  society(),
  can(PERM.assetsEdit),
  anyMeterFeature(),
  validate({ params: s.idParam, body: s.readingReason }),
  h(async (req, res) => ok(res, await rs.rejectReading(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/utility-readings/:id/void',
  society(),
  can(PERM.assetsEdit),
  anyMeterFeature(),
  validate({ params: s.idParam, body: s.readingReason }),
  stepUp(),
  h(async (req, res) => ok(res, await rs.voidReading(req.ctx, v(req).params.id, v(req).body))),
);

// ------------------------------------------------------------------ 8.9.6 resident view
r.get(
  '/me/utility-readings',
  society(),
  can(PERM.residentDuesView),
  feature(ENT.residentConsumption, 'read'),
  validate({ query: s.meReadings }),
  h(async (req, res) => ok(res, await rs.myConsumption(req.ctx, v(req).query))),
);
