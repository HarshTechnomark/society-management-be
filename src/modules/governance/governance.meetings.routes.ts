import { Router } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { idempotency } from '../../middlewares/idempotency.middleware';
import { requirePermission as can } from '../../middlewares/permission.middleware';
import { created, noContent, ok, okList } from '../../utils/response';
import { ENT, PERM } from './governance.constants';
import { feature, h, society, stepUp, v } from './governance.http';
import * as ms from './governance.meetings.service';
import * as s from './governance.meetings.validation';

/** Part 22.1 routes: meetings, notice, agenda, invitees, resident meeting list and RSVP (8.1 rows 1–17, 37–39). */
export const governanceMeetingRoutes = Router();
const r = governanceMeetingRoutes;
const sched = (mode?: 'read') => feature(ENT.meetingScheduler, mode);
const agenda = (mode?: 'read') => feature(ENT.agendaBuilder, mode);

r.get(
  '/meetings',
  society(),
  can(PERM.meetingsView),
  sched('read'),
  validate({ query: s.meetingList }),
  h(async (req, res) => {
    const out = await ms.listMeetings(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.post(
  '/meetings',
  society(),
  can(PERM.meetingsCreate),
  sched(),
  validate({ body: s.meetingCreate }),
  idempotency(),
  h(async (req, res) => created(res, await ms.createMeeting(req.ctx, v(req).body), 'Meeting saved as draft')),
);
r.get(
  '/meetings/:id',
  society(),
  can(PERM.meetingsView),
  sched('read'),
  validate({ params: s.idParam }),
  h(async (req, res) => ok(res, await ms.meetingDetail(req.ctx, v(req).params.id))),
);
r.patch(
  '/meetings/:id',
  society(),
  can(PERM.meetingsEdit),
  sched(),
  validate({ params: s.idParam, body: s.meetingPatch }),
  h(async (req, res) => ok(res, await ms.patchMeeting(req.ctx, v(req).params.id, v(req).body))),
);
r.delete(
  '/meetings/:id',
  society(),
  can(PERM.meetingsEdit),
  sched(),
  validate({ params: s.idParam, body: s.meetingDelete }),
  h(async (req, res) => {
    await ms.deleteMeeting(req.ctx, v(req).params.id, v(req).body.version);
    return noContent(res);
  }),
);
r.post(
  '/meetings/:id/publish',
  society(),
  can(PERM.meetingsApprove),
  feature(ENT.noticePeriodEngine),
  validate({ params: s.idParam, body: s.meetingPublish }),
  h(async (req, res) =>
    ok(res, await ms.publishMeeting(req.ctx, v(req).params.id, v(req).body), 'Notice issued'),
  ),
);
r.post(
  '/meetings/:id/cancel',
  society(),
  can(PERM.meetingsApprove),
  sched(),
  validate({ params: s.idParam, body: s.meetingCancel }),
  stepUp(),
  h(async (req, res) =>
    ok(res, await ms.cancelMeeting(req.ctx, v(req).params.id, v(req).body), 'Meeting cancelled'),
  ),
);

// ------------------------------------------------------------------ agenda (literal sub-paths before `:itemId`)
r.get(
  '/meetings/:id/agenda',
  society(),
  can(PERM.meetingsView),
  agenda('read'),
  validate({ params: s.idParam }),
  h(async (req, res) => ok(res, await ms.getAgenda(req.ctx, v(req).params.id))),
);
r.post(
  '/meetings/:id/agenda',
  society(),
  can(PERM.meetingsCreate),
  agenda(),
  validate({ params: s.idParam, body: s.agendaCreate }),
  idempotency(),
  h(async (req, res) => created(res, await ms.addAgendaItem(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/meetings/:id/agenda/reorder',
  society(),
  can(PERM.meetingsEdit),
  agenda(),
  validate({ params: s.idParam, body: s.agendaReorder }),
  h(async (req, res) => ok(res, await ms.reorderAgenda(req.ctx, v(req).params.id, v(req).body))),
);
r.post(
  '/meetings/:id/agenda/apply-template',
  society(),
  can(PERM.meetingsEdit),
  agenda(),
  validate({ params: s.idParam, body: s.empty }),
  h(async (req, res) => ok(res, await ms.applyAgendaTemplate(req.ctx, v(req).params.id))),
);
r.patch(
  '/meetings/:id/agenda/:itemId',
  society(),
  can(PERM.meetingsEdit),
  agenda(),
  validate({ params: s.itemParam, body: s.agendaPatch }),
  h(async (req, res) =>
    ok(res, await ms.patchAgendaItem(req.ctx, v(req).params.id, v(req).params.itemId, v(req).body)),
  ),
);
r.delete(
  '/meetings/:id/agenda/:itemId',
  society(),
  can(PERM.meetingsEdit),
  agenda(),
  validate({ params: s.itemParam, body: s.agendaDelete }),
  h(async (req, res) => {
    await ms.deleteAgendaItem(req.ctx, v(req).params.id, v(req).params.itemId, v(req).body.version);
    return noContent(res);
  }),
);

// ------------------------------------------------------------------ invitees
r.get(
  '/meetings/:id/attendees',
  society(),
  can(PERM.meetingsView),
  sched('read'),
  validate({ params: s.idParam }),
  h(async (req, res) => ok(res, await ms.listAttendees(req.ctx, v(req).params.id))),
);
r.post(
  '/meetings/:id/attendees',
  society(),
  can(PERM.meetingsEdit),
  sched(),
  validate({ params: s.idParam, body: s.attendeesAdd }),
  h(async (req, res) => created(res, await ms.addAttendees(req.ctx, v(req).params.id, v(req).body))),
);
r.delete(
  '/meetings/:id/attendees/:attendeeId',
  society(),
  can(PERM.meetingsEdit),
  sched(),
  validate({ params: s.attendeeParam }),
  h(async (req, res) => {
    await ms.removeAttendee(req.ctx, v(req).params.id, v(req).params.attendeeId);
    return noContent(res);
  }),
);

// ------------------------------------------------------------------ resident
r.get(
  '/me/meetings',
  society(),
  can(PERM.residentView),
  sched('read'),
  validate({ query: s.myMeetingList }),
  h(async (req, res) => {
    const out = await ms.myMeetings(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
r.get(
  '/me/meetings/:id',
  society(),
  can(PERM.residentView),
  sched('read'),
  validate({ params: s.idParam }),
  h(async (req, res) => ok(res, await ms.myMeeting(req.ctx, v(req).params.id))),
);
r.put(
  '/me/meetings/:id/rsvp',
  society(),
  can(PERM.residentCreate),
  sched(),
  validate({ params: s.idParam, body: s.rsvp }),
  h(async (req, res) => ok(res, await ms.setRsvp(req.ctx, v(req).params.id, v(req).body))),
);
r.get(
  '/me/governance/people',
  society(),
  can(PERM.residentView),
  sched('read'),
  validate({ query: s.peoplePicker }),
  h(async (req, res) => ok(res, await ms.pickPeople(req.ctx, v(req).query))),
);
r.get(
  '/governance/people',
  society(),
  can(PERM.meetingsCreate, PERM.meetingsEdit),
  sched('read'),
  validate({ query: s.memberPicker }),
  h(async (req, res) => {
    const out = await ms.memberPicker(req.ctx, v(req).query);
    return okList(res, out.data, out.pagination);
  }),
);
