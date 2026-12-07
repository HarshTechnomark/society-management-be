import { Router } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { created, ok, okList } from '../../utils/response';
import { ENT, PERM } from './governance.constants';
import { checkInLimit, feature, featureWhen, h, society, v } from './governance.http';
import * as cs from './governance.conduct.service';
import * as rs from './governance.resolutions.service';
import * as mn from './governance.minutes.service';
import * as as from './governance.actions.service';
import * as s from './governance.conduct.validation';

/**
 * Part 22.2 routes: running a meeting, attendance, quorum, QR, meeting proxies, resolutions, minutes, action items (8.1 rows 8, 13–36,
 * 40–42). Action item PATCH / complete / cancel / reopen carry `governance.meetings.view`; the service checks owner or edit (README D17).
 */
export const governanceConductRoutes = Router();
const r = governanceConductRoutes;
const sched = (mode?: 'read') => feature(ENT.meetingScheduler, mode);
const qr = () => feature(ENT.qrAttendance);
const res_ = (mode?: 'read') => feature(ENT.resolutions, mode);
const minutes = (mode?: 'read') => feature(ENT.minutes, mode);
const actions = (mode?: 'read') => feature(ENT.actionItems, mode);

// ------------------------------------------------------------------ run the meeting
r.post(
  '/meetings/:id/start',
  society(),
  can(PERM.meetingsEdit),
  sched(),
  validate({ params: s.idParam, body: s.versionOnly }),
  h(async (req, res) =>
    ok(res, await cs.startMeeting(req.ctx, v(req).params.id, v(req).body.version), 'Meeting started'),
  ),
);
r.post(
  '/meetings/:id/adjourn',
  society(),
  can(PERM.meetingsEdit),
  sched(),
  validate({ params: s.idParam, body: s.meetingAdjourn }),
  h(async (req, res) =>
    ok(res, await cs.adjournMeeting(req.ctx, v(req).params.id, v(req).body), 'Meeting adjourned'),
  ),
);
r.post(
  '/meetings/:id/close',
  society(),
  can(PERM.meetingsEdit),
  sched(),
  validate({ params: s.idParam, body: s.versionOnly }),
  h(async (req, res) =>
    ok(res, await cs.closeMeeting(req.ctx, v(req).params.id, v(req).body.version), 'Meeting closed'),
  ),
);
r.post(
  '/meetings/:id/attendance',
  society(),
  can(PERM.meetingsEdit),
  sched(),
  validate({ params: s.idParam, body: s.attendance }),
  h(async (req, res) => ok(res, await cs.markAttendance(req.ctx, v(req).params.id, v(req).body))),
);
r.get(
  '/meetings/:id/quorum',
  society(),
  can(PERM.meetingsView),
  feature(ENT.liveQuorum, 'read'),
  validate({ params: s.idParam }),
  h(async (req, res) => ok(res, await cs.meetingQuorum(req.ctx, v(req).params.id))),
);
r.get(
  '/meetings/:id/qr',
  society(),
  can(PERM.meetingsEdit),
  feature(ENT.qrAttendance, 'read'),
  validate({ params: s.idParam }),
  h(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    return ok(res, await cs.meetingQr(req.ctx, v(req).params.id));
  }),
);
r.post(
  '/meetings/:id/attendees/:attendeeId/proxy/verify',
  society(),
  can(PERM.meetingsEdit),
  feature(ENT.proxyVoting),
  validate({ params: s.attendeeParam, body: s.proxyVerify }),
  h(async (req, res) =>
    ok(res, await cs.verifyMeetingProxy(req.ctx, v(req).params.id, v(req).params.attendeeId, v(req).body)),
  ),
);
r.post(
  '/me/meetings/:id/check-in',
  society(),
  can(PERM.residentCreate),
  qr(),
  validate({ params: s.idParam, body: s.checkIn }),
  checkInLimit,
  h(async (req, res) => ok(res, await cs.checkIn(req.ctx, v(req).params.id, v(req).body), 'Checked in')),
);
r.post(
  '/me/meetings/:id/join',
  society(),
  can(PERM.residentCreate),
  qr(),
  validate({ params: s.idParam, body: s.empty }),
  checkInLimit,
  h(async (req, res) => ok(res, await cs.joinOnline(req.ctx, v(req).params.id))),
);
r.post(
  '/me/meetings/:id/proxy',
  society(),
  can(PERM.residentCreate),
  feature(ENT.proxyVoting),
  validate({ params: s.idParam, body: s.proxyAppoint }),
  h(async (req, res) =>
    ok(res, await cs.appointMeetingProxy(req.ctx, v(req).params.id, v(req).body), 'Proxy submitted'),
  ),
);
r.delete(
  '/me/meetings/:id/proxy',
  society(),
  can(PERM.residentCreate),
  feature(ENT.proxyVoting),
  validate({ params: s.idParam }),
  h(async (req, res) => ok(res, await cs.withdrawMeetingProxy(req.ctx, v(req).params.id), 'Proxy withdrawn')),
);

// ------------------------------------------------------------------ resolutions (8.4)
r.get(
  '/meetings/:id/resolutions',
  society(),
  can(PERM.meetingsView),
  res_('read'),
  validate({ params: s.idParam }),
  h(async (req, res) => ok(res, await rs.listMeetingResolutions(req.ctx, v(req).params.id))),
);
r.post(
  '/meetings/:id/resolutions',
  society(),
  can(PERM.meetingsEdit),
  res_(),
  validate({ params: s.idParam, body: s.resolutionCreate }),
  featureWhen(ENT.agmEVoting, req => v(req).body.voteSource === 'POLL'),
  idempotency(),
  h(async (req, res) => created(res, await rs.recordResolution(req.ctx, v(req).params.id, v(req).body))),
);
r.get(
  '/resolutions',
  society(),
  can(PERM.meetingsView),
  res_('read'),
  validate({ query: s.resolutionList }),
  h(async (req, res) => {
    const out = await rs.listResolutions(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.get(
  '/resolutions/:id',
  society(),
  can(PERM.meetingsView),
  res_('read'),
  validate({ params: s.idParam }),
  h(async (req, res) => ok(res, await rs.getResolution(req.ctx, v(req).params.id))),
);
r.patch(
  '/resolutions/:id',
  society(),
  can(PERM.meetingsEdit),
  res_(),
  validate({ params: s.idParam, body: s.resolutionPatch }),
  h(async (req, res) => ok(res, await rs.patchResolution(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/resolutions/:id/withdraw',
  society(),
  can(PERM.meetingsEdit),
  res_(),
  validate({ params: s.idParam, body: s.versionReason }),
  h(async (req, res) => ok(res, await rs.withdrawResolution(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/resolutions/:id/link',
  society(),
  can(PERM.meetingsEdit),
  res_(),
  validate({ params: s.idParam, body: s.resolutionLink }),
  h(async (req, res) => ok(res, await rs.linkResolution(req.ctx, v(req).params.id, v(req).body))),
);

// ------------------------------------------------------------------ minutes (8.5)
r.get(
  '/meetings/:id/minutes',
  society(),
  can(PERM.meetingsView),
  minutes('read'),
  validate({ params: s.idParam }),
  h(async (req, res) => ok(res, await mn.getMinutes(req.ctx, v(req).params.id))),
);
r.post(
  '/meetings/:id/minutes/generate-draft',
  society(),
  can(PERM.meetingsCreate),
  minutes(),
  validate({ params: s.idParam, body: s.minutesGenerate }),
  h(async (req, res) => ok(res, await mn.generateMinutesDraft(req.ctx, v(req).params.id, v(req).body))),
);
r.put(
  '/meetings/:id/minutes',
  society(),
  can(PERM.meetingsCreate),
  minutes(),
  validate({ params: s.idParam, body: s.minutesSave }),
  h(async (req, res) => ok(res, await mn.saveMinutes(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/meetings/:id/minutes/submit',
  society(),
  can(PERM.meetingsCreate),
  minutes(),
  validate({ params: s.idParam, body: s.versionOnly }),
  h(async (req, res) => ok(res, await mn.submitMinutes(req.ctx, v(req).params.id, v(req).body.version))),
);
r.post(
  '/meetings/:id/minutes/errata',
  society(),
  can(PERM.meetingsApprove),
  minutes(),
  validate({ params: s.idParam, body: s.erratum }),
  h(async (req, res) => ok(res, await mn.addErratum(req.ctx, v(req).params.id, v(req).body))),
);
r.get(
  '/meetings/:id/minutes/download-url',
  society(),
  can(PERM.meetingsView),
  minutes('read'),
  validate({ params: s.idParam }),
  h(async (req, res) => ok(res, await mn.minutesDownloadUrl(req.ctx, v(req).params.id))),
);

// ------------------------------------------------------------------ action items (8.5)
r.get(
  '/action-items',
  society(),
  can(PERM.meetingsView),
  actions('read'),
  validate({ query: s.actionList }),
  h(async (req, res) => {
    const out = await as.listActionItems(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.post(
  '/meetings/:id/action-items',
  society(),
  can(PERM.meetingsCreate),
  actions(),
  validate({ params: s.idParam, body: s.actionCreate }),
  idempotency(),
  h(async (req, res) => created(res, await as.createActionItem(req.ctx, v(req).params.id, v(req).body))),
);
r.patch(
  '/action-items/:id',
  society(),
  can(PERM.meetingsView),
  actions(),
  validate({ params: s.idParam, body: s.actionPatch }),
  h(async (req, res) => ok(res, await as.patchActionItem(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/action-items/:id/complete',
  society(),
  can(PERM.meetingsView),
  actions(),
  validate({ params: s.idParam, body: s.actionComplete }),
  h(async (req, res) => ok(res, await as.completeActionItem(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/action-items/:id/cancel',
  society(),
  can(PERM.meetingsView),
  actions(),
  validate({ params: s.idParam, body: s.reasonBody }),
  h(async (req, res) => ok(res, await as.cancelActionItem(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/action-items/:id/reopen',
  society(),
  can(PERM.meetingsView),
  actions(),
  validate({ params: s.idParam, body: s.empty }),
  h(async (req, res) => ok(res, await as.reopenActionItem(req.ctx, v(req).params.id))),
);
r.get(
  '/me/action-items',
  society(),
  can(PERM.residentView),
  actions('read'),
  validate({ query: s.myActionList }),
  h(async (req, res) => {
    const out = await as.myActionItems(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
