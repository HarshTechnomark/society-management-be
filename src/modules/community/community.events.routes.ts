import { Router, type Request } from 'express';
import { validate } from '../../middlewares/validate.middleware';
import { created, noContent, ok } from '../../utils/response';
import { ENT, PERM } from './community.constants';
import { can, feature, featureWhen, h, idem, society, v } from './community.http';
import { emptyBody, emptyQuery } from './community.validation';
import {
  addPhotosBody,
  cancelBody,
  cancelRsvpBody,
  createEventBody,
  eventIdParam,
  listEventsQuery,
  listPhotosQuery,
  listRsvpsQuery,
  patchEventBody,
  rejectBody,
  rsvpBody,
  rsvpIdParam,
  versionBody,
} from './community.events.validation';
import {
  createEvent,
  deleteEvent,
  getEvent,
  listEvents,
  patchEvent,
  transitionEvent,
} from './community.events.service';
import { cancelRsvpByOrganiser, listRsvps, setRsvp } from './community.rsvp.service';
import { addPhotos, listPhotos } from './community.gallery.service';

/** PART B router (README 7): events, RSVP, attendees, gallery (8.13-8.19). README section 2 rows 34–49. */
export const communityEventRoutes = Router();
const r = communityEventRoutes;

/** BR-26-34 plan keys of the fee modes (after `validate`, so the body is parsed). */
const feeMode = (req: Request) => (req.valid as { body?: { feeMode?: string } } | undefined)?.body?.feeMode;
const feeChecks = [
  featureWhen(ENT.festivalCollection, req => feeMode(req) === 'COLLECTION'),
  featureWhen(ENT.eventTicketing, req => feeMode(req) === 'PER_HEAD'),
];

// 34, 35
r.get(
  '/community/events',
  society(),
  can(PERM.view, PERM.eventsView),
  feature(ENT.events, 'read'),
  validate({ query: listEventsQuery }),
  h(async (req, res) => ok(res, await listEvents(req.ctx, v(req).query))),
);
r.post(
  '/community/events',
  society(),
  can(PERM.eventsCreate, PERM.create),
  feature(ENT.events),
  validate({ query: emptyQuery, body: createEventBody }),
  ...feeChecks,
  idem(),
  h(async (req, res) => created(res, await createEvent(req.ctx, v(req).body))),
);

// 36, 37, 44
r.get(
  '/community/events/:id',
  society(),
  can(PERM.view, PERM.eventsView),
  feature(ENT.events, 'read'),
  validate({ params: eventIdParam, query: emptyQuery }),
  h(async (req, res) => ok(res, await getEvent(req.ctx, v(req).params.id))),
);
r.patch(
  '/community/events/:id',
  society(),
  can(PERM.create, PERM.eventsCreate, PERM.eventsEdit),
  feature(ENT.events),
  validate({ params: eventIdParam, query: emptyQuery, body: patchEventBody }),
  ...feeChecks,
  h(async (req, res) => ok(res, await patchEvent(req.ctx, v(req).params.id, v(req).body))),
);
r.delete(
  '/community/events/:id',
  society(),
  can(PERM.create, PERM.eventsCreate, PERM.eventsDelete),
  feature(ENT.events),
  validate({ params: eventIdParam, query: emptyQuery, body: emptyBody.optional() }),
  h(async (req, res) => {
    await deleteEvent(req.ctx, v(req).params.id);
    noContent(res);
  }),
);

// 38–43 state routes (8.16)
const state = (
  path: string,
  perms: Parameters<typeof can>,
  action: 'publish' | 'submit' | 'withdraw' | 'approve' | 'reject' | 'cancel',
  body = versionBody,
) =>
  r.post(
    `/community/events/:id/${path}`,
    society(),
    can(...perms),
    feature(ENT.events),
    validate({ params: eventIdParam, query: emptyQuery, body }),
    h(async (req, res) => ok(res, await transitionEvent(req.ctx, v(req).params.id, action, v(req).body))),
  );
state('publish', [PERM.create, PERM.eventsCreate], 'publish');
state('submit', [PERM.create], 'submit');
state('withdraw', [PERM.create, PERM.eventsCreate], 'withdraw');
state('approve', [PERM.eventsEdit], 'approve');
state('reject', [PERM.eventsEdit], 'reject', rejectBody as never);
state('cancel', [PERM.create, PERM.eventsCreate, PERM.eventsEdit], 'cancel', cancelBody as never);

// 45–47 RSVP and attendees (8.17, 8.18)
r.put(
  '/community/events/:id/rsvp',
  society(),
  can(PERM.create),
  feature(ENT.events),
  validate({ params: eventIdParam, query: emptyQuery, body: rsvpBody }),
  idem(),
  h(async (req, res) => ok(res, await setRsvp(req.ctx, v(req).params.id, v(req).body), 'RSVP saved')),
);
r.get(
  '/community/events/:id/rsvps',
  society(),
  can(PERM.view, PERM.eventsView),
  feature(ENT.events, 'read'),
  validate({ params: eventIdParam, query: listRsvpsQuery }),
  h(async (req, res) => ok(res, await listRsvps(req.ctx, v(req).params.id, v(req).query))),
);
r.post(
  '/community/events/:id/rsvps/:rsvpId/cancel',
  society(),
  can(PERM.create, PERM.eventsCreate, PERM.eventsEdit),
  feature(ENT.events),
  validate({ params: rsvpIdParam, query: emptyQuery, body: cancelRsvpBody }),
  h(async (req, res) =>
    ok(res, await cancelRsvpByOrganiser(req.ctx, v(req).params.id, v(req).params.rsvpId, v(req).body)),
  ),
);

// 48, 49 gallery (8.19)
r.get(
  '/community/events/:id/photos',
  society(),
  can(PERM.view, PERM.eventsView),
  feature(ENT.gallery, 'read'),
  validate({ params: eventIdParam, query: listPhotosQuery }),
  h(async (req, res) => ok(res, await listPhotos(req.ctx, v(req).params.id, v(req).query))),
);
r.post(
  '/community/events/:id/photos',
  society(),
  can(PERM.create, PERM.eventsView),
  feature(ENT.gallery),
  validate({ params: eventIdParam, query: emptyQuery, body: addPhotosBody }),
  idem(),
  h(async (req, res) => created(res, await addPhotos(req.ctx, v(req).params.id, v(req).body))),
);
