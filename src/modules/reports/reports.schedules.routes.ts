import { Router } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { created, noContent, ok, okList } from '../../utils/response';
import { ENT, PERM } from './reports.constants';
import { feature, h, runNowLimit, society, v } from './reports.http';
import * as s from './reports.validation';
import * as svc from './reports.schedules.service';

/** Part 24.4 schedule routes (8.8). The limit `limit.scheduled_reports` is consumed by the service in the create transaction. */
export const reportsScheduleRoutes = Router();
const r = reportsScheduleRoutes;
const base = [society(), can(PERM.reportsExport)] as const;

r.get(
  '/reports/schedules',
  ...base,
  feature(ENT.scheduledEmails, 'read'),
  validate({ query: s.scheduleList }),
  h(async (req, res) => {
    const out = await svc.listSchedules(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.post(
  '/reports/schedules',
  ...base,
  feature(ENT.scheduledEmails),
  validate({ body: s.scheduleCreate }),
  idempotency(),
  h(async (req, res) => created(res, await svc.createSchedule(req.ctx, v(req).body), 'Schedule created')),
);
r.get(
  '/reports/schedules/:id',
  ...base,
  feature(ENT.scheduledEmails, 'read'),
  validate({ params: s.idParam, query: s.empty }),
  h(async (req, res) => ok(res, await svc.getSchedule(req.ctx, v(req).params.id))),
);
r.patch(
  '/reports/schedules/:id',
  ...base,
  feature(ENT.scheduledEmails),
  validate({ params: s.idParam, body: s.schedulePatch }),
  h(async (req, res) =>
    ok(res, await svc.updateSchedule(req.ctx, v(req).params.id, v(req).body), 'Schedule updated'),
  ),
);
r.post(
  '/reports/schedules/:id/pause',
  ...base,
  feature(ENT.scheduledEmails),
  validate({ params: s.idParam, body: s.stateBody }),
  h(async (req, res) => ok(res, await svc.pauseSchedule(req.ctx, v(req).params.id), 'Schedule paused')),
);
r.post(
  '/reports/schedules/:id/resume',
  ...base,
  feature(ENT.scheduledEmails),
  validate({ params: s.idParam, body: s.stateBody }),
  h(async (req, res) => ok(res, await svc.resumeSchedule(req.ctx, v(req).params.id), 'Schedule resumed')),
);
r.post(
  '/reports/schedules/:id/run-now',
  ...base,
  feature(ENT.scheduledEmails),
  validate({ params: s.idParam, body: s.stateBody }),
  runNowLimit,
  idempotency(),
  h(async (req, res) =>
    ok(res, await svc.runNow(req.ctx, v(req).params.id, String(req.get('idempotency-key'))), 'Run started'),
  ),
);
r.delete(
  '/reports/schedules/:id',
  ...base,
  feature(ENT.scheduledEmails),
  validate({ params: s.idParam }),
  h(async (req, res) => {
    await svc.deleteSchedule(req.ctx, v(req).params.id);
    return noContent(res);
  }),
);
