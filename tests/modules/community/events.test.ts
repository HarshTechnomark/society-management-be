import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, closeDb, CommunityEvent, EventRsvp } from '../../../src/models';
import { listRoutes } from '../../../src/modules/access-control/access-control.registry';
import { communityNotifyCalls } from '../../../src/modules/community/community.notify';
import { setEventPorts } from '../../../src/modules/community/community.events.ports';
import { drainQueues } from '../../../src/lib/queue';
import { app } from '../../helpers/auth';
import { featureOff } from '../../helpers/society-setup';
import { residentSociety } from '../../helpers/residents';
import { setSetting, setSocietyStatus } from '../../helpers/resident';
import {
  act,
  createEv,
  eventWorld,
  evBody,
  idem,
  publishedEv,
  resetEvents,
  rsvp,
  type EventWorld,
  booking,
  loc,
} from './events.helpers';

afterAll(closeDb);
let w: EventWorld;
beforeEach(async () => {
  await resetEvents();
  w = await eventWorld();
});

describe('route table (README 2 rows 34–49)', () => {
  it('permissions, plan keys (read mode on GET) and Idempotency-Key exactly as the contract', () => {
    const rows = listRoutes(app).filter(r => r.path.startsWith('/community/events'));
    const by = (m: string, p: string) => rows.find(r => r.method === m && r.path === p)!;
    const exp = (m: string, p: string, perms: string[], features: string[], idempotent = false) =>
      expect(by(m, p), `${m} ${p}`).toMatchObject({
        kind: 'society',
        permissions: perms,
        features,
        idempotent,
        allowWhenSuspended: false,
      });
    const V = 'resident.community.view';
    const C = 'resident.community.create';
    const EV = 'community.events.view';
    const EC = 'community.events.create';
    const EE = 'community.events.edit';
    const ED = 'community.events.delete';
    const EVT = 'community.events_with_rsvp';
    const GAL = 'community.photo_gallery';
    exp('GET', '/community/events', [V, EV], [EVT]);
    exp('POST', '/community/events', [EC, C], [EVT], true);
    exp('GET', '/community/events/:id', [V, EV], [EVT]);
    exp('PATCH', '/community/events/:id', [C, EC, EE], [EVT]);
    exp('DELETE', '/community/events/:id', [C, EC, ED], [EVT]);
    exp('POST', '/community/events/:id/publish', [C, EC], [EVT]);
    exp('POST', '/community/events/:id/submit', [C], [EVT]);
    exp('POST', '/community/events/:id/withdraw', [C, EC], [EVT]);
    exp('POST', '/community/events/:id/approve', [EE], [EVT]);
    exp('POST', '/community/events/:id/reject', [EE], [EVT]);
    exp('POST', '/community/events/:id/cancel', [C, EC, EE], [EVT]);
    exp('PUT', '/community/events/:id/rsvp', [C], [EVT], true);
    exp('GET', '/community/events/:id/rsvps', [V, EV], [EVT]);
    exp('POST', '/community/events/:id/rsvps/:rsvpId/cancel', [C, EC, EE], [EVT]);
    exp('GET', '/community/events/:id/photos', [V, EV], [GAL]);
    exp('POST', '/community/events/:id/photos', [C, EV], [GAL], true);
    expect(rows).toHaveLength(16);
  });
});

describe('create, read, edit (8.13–8.15)', () => {
  it('official event: 201 DRAFT EventDto with every contract key, audited; Idempotency-Key replays; residents do not see drafts', async () => {
    const body = evBody({ capacity: 100, rsvpDeadlineAt: '2026-11-07T13:30:00.000Z' });
    const key = idem();
    const r = await w.c('post', '/community/events', body, { headers: key });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const again = await w.c('post', '/community/events', body, { headers: key });
    expect(again.body.data.id).toBe(r.body.data.id);
    expect(await CommunityEvent.count()).toBe(1);
    const d = r.body.data;
    expect(Object.keys(d).sort()).toEqual(
      [
        'id',
        'title',
        'description',
        'category',
        'status',
        'startAt',
        'endAt',
        'cancelReason',
        'venue',
        'audience',
        'buildingId',
        'groupId',
        'organiser',
        'capacity',
        'confirmedHeadCount',
        'seatsLeft',
        'maxGuestsPerRsvp',
        'allowWaitlist',
        'rsvpDeadlineAt',
        'fee',
        'coverPhoto',
        'myRsvp',
        'galleryOpen',
        'version',
        'reviewNote',
        'rsvpSummary',
        'attendees',
      ].sort(),
    );
    expect(d).toMatchObject({
      status: 'DRAFT',
      cancelReason: null,
      description: '',
      venue: {
        type: 'CUSTOM',
        locationNodeId: null,
        locationName: null,
        bookingId: null,
        bookingStatus: null,
        amenityName: null,
        venueText: 'Clubhouse lawn',
      },
      capacity: 100,
      seatsLeft: 100,
      maxGuestsPerRsvp: 4,
      allowWaitlist: true,
      fee: { mode: 'NONE', perHeadPaise: null, dueDate: null, collection: null },
      myRsvp: null,
      galleryOpen: false,
      version: 1,
      rsvpSummary: { goingHeads: 0, goingRsvps: 0, maybe: 0, waitlistedRsvps: 0 },
      attendees: [],
    });
    expect(await AuditLog.count({ where: { action: 'community.event.created', entityId: d.id } })).toBe(1);
    expect((await w.owner.c('get', `/community/events/${d.id}`)).status).toBe(404);
    const list = await w.owner.c('get', '/community/events', undefined, { query: { view: 'UPCOMING' } });
    expect(list.body.data).toMatchObject({ items: [], page: 1, limit: 20, total: 0 });
  });

  it('T26-27 end before start, a start under one hour away, more than 14 days long, deadline after start: 422 EVENT_TIME_INVALID', async () => {
    for (const o of [
      { endAt: '2026-11-08T12:00:00.000Z' },
      { startAt: '2026-11-01T05:00:00.000Z', endAt: '2026-11-01T07:00:00.000Z' },
      { endAt: '2026-11-23T13:30:00.000Z' },
      { rsvpDeadlineAt: '2026-11-08T14:00:00.000Z' },
      { rsvpDeadlineAt: '2026-10-31T10:00:00.000Z' }, // a deadline in the past
    ]) {
      const r = await w.c('post', '/community/events', evBody(o), { headers: idem() });
      expect(r.status, JSON.stringify(o)).toBe(422);
      expect(r.body.code).toBe('EVENT_TIME_INVALID');
    }
    expect(await CommunityEvent.count()).toBe(0);
  });

  it('T26-28 venue LOCATION of another society node is 422 EVENT_VENUE_INVALID; an own node works and shows its name', async () => {
    const other = await residentSociety({ name: 'Green Park CHS', flats: 1 });
    const foreign = await loc(other.c, 'Their garden');
    const bad = await w.c(
      'post',
      '/community/events',
      evBody({ venueType: 'LOCATION', locationNodeId: foreign, venueText: undefined }),
      { headers: idem() },
    );
    expect(bad.status).toBe(422);
    expect(bad.body.code).toBe('EVENT_VENUE_INVALID');
    const mine = await loc(w.c, 'Clubhouse');
    const d = await createEv(w.c, { venueType: 'LOCATION', locationNodeId: mine, venueText: undefined });
    expect(d.venue).toMatchObject({ type: 'LOCATION', locationNodeId: mine, locationName: 'Clubhouse' });
    // cross-field rules are 400
    const r = await w.c('post', '/community/events', evBody({ venueType: 'BOOKING' }), { headers: idem() });
    expect(r.status).toBe(400);
  });

  it('BR-26-30 BOOKING: CONFIRMED booking of the flat covering the time; residents only their flat; one PUBLISHED event per booking (409 DUPLICATE)', async () => {
    await setSetting(w.sid, 'community.residentEventsMode', 'OPEN');
    const b = await booking(w, w.a101.id);
    const tenantTry = await w.tenant.c(
      'post',
      '/community/events',
      evBody({ venueType: 'BOOKING', bookingId: b, venueText: undefined }),
      { headers: idem() },
    );
    expect(tenantTry.body.code).toBe('EVENT_VENUE_INVALID'); // A-101 is not the tenant's flat
    const short = await w.owner.c(
      'post',
      '/community/events',
      evBody({ venueType: 'BOOKING', bookingId: b, venueText: undefined, endAt: '2026-11-08T18:30:00.000Z' }),
      { headers: idem() },
    );
    expect(short.body.code).toBe('EVENT_VENUE_INVALID');
    const cancelled = await booking(w, w.a101.id, { status: 'CANCELLED' });
    const c2 = await w.owner.c(
      'post',
      '/community/events',
      evBody({ venueType: 'BOOKING', bookingId: cancelled, venueText: undefined }),
      { headers: idem() },
    );
    expect(c2.body.code).toBe('EVENT_VENUE_INVALID');
    const d = await createEv(w.owner.c, { venueType: 'BOOKING', bookingId: b, venueText: undefined });
    expect(d.venue).toMatchObject({ type: 'BOOKING', bookingId: b, bookingStatus: 'CONFIRMED' });
    expect(d.venue.amenityName).toMatch(/^Clubhouse/);
    await act(w.owner.c, d.id, 'publish', { version: d.version });
    const dup = await w.c(
      'post',
      '/community/events',
      evBody({ venueType: 'BOOKING', bookingId: b, venueText: undefined }),
      { headers: idem() },
    );
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe('DUPLICATE');
  });

  it('BR-26-28 residents: mode OFF 403 COMMUNITY_ROLE_NOT_ALLOWED; tenants blocked by the setting; residents cannot set a fee; a guard has no permission', async () => {
    await setSetting(w.sid, 'community.residentEventsMode', 'OFF');
    let r = await w.owner.c('post', '/community/events', evBody(), { headers: idem() });
    expect(r.body.code).toBe('COMMUNITY_ROLE_NOT_ALLOWED');
    await setSetting(w.sid, 'community.residentEventsMode', 'APPROVAL');
    await setSetting(w.sid, 'community.tenantsCanPost', false);
    r = await w.tenant.c('post', '/community/events', evBody(), { headers: idem() });
    expect(r.body.code).toBe('COMMUNITY_ROLE_NOT_ALLOWED');
    r = await w.owner.c(
      'post',
      '/community/events',
      evBody({ feeMode: 'PER_HEAD', feePerHeadPaise: 25_000, feeDueDate: '2026-11-07' }),
      { headers: idem() },
    );
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('PERMISSION_DENIED');
    const d = await createEv(w.owner.c);
    expect(d.organiser).toMatchObject({ displayName: 'Priya S.', isMe: true });
    expect(d.organiser.unitLabel).toBe(w.a101.label);
  });

  it('audience BUILDING and GROUP: building of another society 404; group needs an ACTIVE group and a group ADMIN or an event creator', async () => {
    const other = await residentSociety({ name: 'Green Park CHS', flats: 1 });
    let r = await w.c(
      'post',
      '/community/events',
      evBody({ audience: 'BUILDING', buildingId: other.buildingId }),
      { headers: idem() },
    );
    expect(r.status).toBe(404);
    const d = await createEv(w.c, { audience: 'BUILDING', buildingId: w.buildingId });
    expect(d).toMatchObject({ audience: 'BUILDING', buildingId: w.buildingId });
    r = await w.c('post', '/community/events', evBody({ audience: 'GROUP' }), { headers: idem() });
    expect(r.status).toBe(400);
    r = await w.c('post', '/community/events', evBody({ audience: 'GROUP', groupId: 999999 }), {
      headers: idem(),
    });
    expect(r.status).toBe(404);
  });

  it('BR-26-6 audience: OWNERS events are hidden from the tenant (404) and listed for owners; organiser sees own drafts', async () => {
    const e = await publishedEv(w, { audience: 'OWNERS' });
    expect((await w.tenant.c('get', `/community/events/${e.id}`)).status).toBe(404);
    expect((await rsvp(w.tenant.c, e.id, { status: 'GOING' })).status).toBe(404);
    const own = await w.owner.c('get', `/community/events/${e.id}`);
    expect(own.status).toBe(200);
    expect(own.body.data).not.toHaveProperty('rsvpSummary');
    expect(own.body.data.attendees).toBeNull();
    expect(own.body.data.reviewNote).toBeNull();
    const list = await w.owner.c('get', '/community/events');
    expect(list.body.data.items.map((x: any) => x.id)).toEqual([e.id]);
    expect(list.body.data.items[0]).not.toHaveProperty('attendees');
    expect((await w.tenant.c('get', '/community/events')).body.data.total).toBe(0);
    // view ALL needs community.events.view; status only with ALL
    expect((await w.owner.c('get', '/community/events', undefined, { query: { view: 'ALL' } })).status).toBe(
      403,
    );
    expect((await w.c('get', '/community/events', undefined, { query: { status: 'DRAFT' } })).status).toBe(
      400,
    );
    const all = await w.c('get', '/community/events', undefined, {
      query: { view: 'ALL', status: 'PUBLISHED' },
    });
    expect(all.body.data.total).toBe(1);
  });

  it('views PAST and MINE, filters from/to (society dates) and category', async () => {
    const a = await publishedEv(w, { title: 'Yoga morning', category: 'WELLNESS' });
    const b = await publishedEv(w, {
      title: 'Kids art',
      category: 'KIDS',
      startAt: '2026-11-20T04:30:00.000Z',
      endAt: '2026-11-20T06:30:00.000Z',
    });
    await rsvp(w.owner.c, b.id, { status: 'MAYBE' });
    const mine = await w.owner.c('get', '/community/events', undefined, { query: { view: 'MINE' } });
    expect(mine.body.data.items.map((x: any) => x.id)).toEqual([b.id]);
    const kids = await w.owner.c('get', '/community/events', undefined, { query: { category: 'KIDS' } });
    expect(kids.body.data.items.map((x: any) => x.id)).toEqual([b.id]);
    const range = await w.owner.c('get', '/community/events', undefined, {
      query: { from: '2026-11-08', to: '2026-11-08' },
    });
    expect(range.body.data.items.map((x: any) => x.id)).toEqual([a.id]);
    expect(
      (
        await w.owner.c('get', '/community/events', undefined, {
          query: { from: '2026-11-09', to: '2026-11-08' },
        })
      ).status,
    ).toBe(400);
    await act(w.c, a.id, 'cancel', { version: a.version, reason: 'Rain expected' });
    const past = await w.owner.c('get', '/community/events', undefined, { query: { view: 'PAST' } });
    expect(past.body.data.items.map((x: any) => x.id)).toEqual([a.id]);
    expect((await w.owner.c('get', '/community/events', undefined, { query: { bogus: '1' } })).status).toBe(
      400,
    );
  });

  it('PATCH: version required (409 STALE_VERSION), organiser or admin only, PENDING/CANCELLED 409 INVALID_STATE; time change notifies GOING users', async () => {
    const e = await publishedEv(w, { capacity: 10 });
    expect((await w.c('patch', `/community/events/${e.id}`, { title: 'New title' })).status).toBe(400);
    expect(
      (await w.c('patch', `/community/events/${e.id}`, { version: 99, title: 'New title' })).body.code,
    ).toBe('STALE_VERSION');
    expect(
      (await w.owner.c('patch', `/community/events/${e.id}`, { version: e.version, title: 'Mine now' }))
        .status,
    ).toBe(403);
    expect(
      (await w.c('patch', `/community/events/${e.id}`, { version: e.version, audience: 'OWNERS' })).status,
    ).toBe(400);
    await rsvp(w.owner.c, e.id, { status: 'GOING', guestCount: 1 });
    communityNotifyCalls.length = 0;
    const r = await w.c('patch', `/community/events/${e.id}`, {
      version: e.version,
      startAt: '2026-11-09T13:30:00.000Z',
      endAt: '2026-11-09T16:30:00.000Z',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({ version: e.version + 1, startAt: '2026-11-09T13:30:00.000Z' });
    await drainQueues();
    const upd = communityNotifyCalls.filter(n => n.templateKey === 'community.event_updated');
    expect(upd).toHaveLength(1);
    expect(upd[0]!.recipients).toEqual([w.owner.user.id]);
    const audit = await AuditLog.findOne({ where: { action: 'community.event.updated', entityId: e.id } });
    expect(Object.keys((audit!.after as any) ?? {}).sort()).toEqual(['endAt', 'startAt']);
    // a past RSVP deadline is refused on PATCH too (browser test LOW-9); a future one is kept
    const past = await w.c('patch', `/community/events/${e.id}`, {
      version: e.version + 1,
      rsvpDeadlineAt: '2026-10-31T10:00:00.000Z',
    });
    expect([past.status, past.body.code, past.body.errors?.[0]?.field]).toEqual([
      422,
      'EVENT_TIME_INVALID',
      'rsvpDeadlineAt',
    ]);
    // T26-35
    const low = await w.c('patch', `/community/events/${e.id}`, { version: e.version + 1, capacity: 1 });
    expect(low.status).toBe(422);
    expect(low.body.code).toBe('EVENT_CAPACITY_BELOW_CONFIRMED');
    const guests = await w.c('patch', `/community/events/${e.id}`, {
      version: e.version + 1,
      maxGuestsPerRsvp: 2,
    });
    expect(guests.status).toBe(400);
    await act(w.c, e.id, 'cancel', { version: e.version + 1, reason: 'Hall unavailable' });
    expect(
      (await w.c('patch', `/community/events/${e.id}`, { version: e.version + 2, title: 'Again' })).body.code,
    ).toBe('INVALID_STATE');
  });

  it('DELETE: DRAFT only by the organiser or community.events.delete; 204; then 404', async () => {
    await setSetting(w.sid, 'community.residentEventsMode', 'OPEN');
    const d = await createEv(w.owner.c);
    expect((await w.tenant.c('delete', `/community/events/${d.id}`)).status).toBe(404);
    expect((await w.committee.c('delete', `/community/events/${d.id}`)).status).toBe(403);
    expect((await w.owner.c('delete', `/community/events/${d.id}`)).status).toBe(204);
    expect((await w.owner.c('get', `/community/events/${d.id}`)).status).toBe(404);
    expect(await AuditLog.count({ where: { action: 'community.event.deleted', entityId: d.id } })).toBe(1);
    const p = await publishedEv(w);
    expect((await w.c('delete', `/community/events/${p.id}`)).body.code).toBe('INVALID_STATE');
  });
});

describe('state routes (8.16, 6.3)', () => {
  it('resident proposal (APPROVAL): submit → pending notice to events.edit; self approval 403; reject with note → DRAFT; resubmit; committee approves → published fan-out', async () => {
    const d = await createEv(w.owner.c);
    expect(
      (await w.owner.c('post', `/community/events/${d.id}/publish`, { version: d.version })).status,
    ).toBe(403);
    const s1 = (await act(w.owner.c, d.id, 'submit', { version: d.version })).data;
    expect(s1.status).toBe('PENDING_REVIEW');
    const pending = communityNotifyCalls.find(n => n.templateKey === 'community.event_proposal_pending')!;
    expect(pending.recipients).toEqual([{ permission: 'community.events.edit' }]);
    expect(pending.data).toMatchObject({ title: 'Diwali Get-together', organiserName: 'Priya S.' });
    expect(
      (await w.owner.c('post', `/community/events/${d.id}/approve`, { version: s1.version })).status,
    ).toBe(403);
    const short = await w.committee.c(
      'post',
      `/community/events/${d.id}/reject`,
      { version: s1.version, note: 'no' },
      { headers: idem() },
    );
    expect(short.status).toBe(400);
    const rj = (
      await act(w.committee.c, d.id, 'reject', { version: s1.version, note: 'Pick another date please' })
    ).data;
    expect(rj).toMatchObject({ status: 'DRAFT', reviewNote: 'Pick another date please' }); // the committee holds events.view
    const own = await w.owner.c('get', `/community/events/${d.id}`);
    expect(own.body.data.reviewNote).toBe('Pick another date please');
    const s2 = (await act(w.owner.c, d.id, 'submit', { version: rj.version })).data;
    const wd = (await act(w.owner.c, d.id, 'withdraw', { version: s2.version })).data;
    expect(wd.status).toBe('DRAFT');
    const s3 = (await act(w.owner.c, d.id, 'submit', { version: wd.version })).data;
    communityNotifyCalls.length = 0;
    const ap = (await act(w.committee.c, d.id, 'approve', { version: s3.version })).data;
    expect(ap.status).toBe('PUBLISHED');
    await drainQueues();
    expect(communityNotifyCalls.map(n => n.templateKey).sort()).toEqual([
      'community.event_proposal_decided',
      'community.event_published',
    ]);
    expect(communityNotifyCalls.find(n => n.templateKey === 'community.event_published')!.recipients).toEqual(
      [{ audience: { type: 'ALL' } }],
    );
    expect(
      communityNotifyCalls.find(n => n.templateKey === 'community.event_proposal_decided')!.data,
    ).toMatchObject({ decision: 'APPROVED' });
    for (const a of ['submitted', 'rejected', 'withdrawn', 'approved'])
      expect(
        await AuditLog.count({ where: { action: `community.event.${a}`, entityId: d.id } }),
        a,
      ).toBeGreaterThan(0);
  });

  it('OPEN mode: the organiser publishes; submit is 409; wrong status 409 INVALID_STATE; stale version 409', async () => {
    await setSetting(w.sid, 'community.residentEventsMode', 'OPEN');
    const d = await createEv(w.owner.c);
    expect(
      (await w.owner.c('post', `/community/events/${d.id}/submit`, { version: d.version })).body.code,
    ).toBe('INVALID_STATE');
    expect((await w.owner.c('post', `/community/events/${d.id}/publish`, { version: 9 })).body.code).toBe(
      'STALE_VERSION',
    );
    const p = (await act(w.owner.c, d.id, 'publish', { version: d.version })).data;
    expect(p.status).toBe('PUBLISHED');
    expect(
      (await w.owner.c('post', `/community/events/${d.id}/publish`, { version: p.version })).body.code,
    ).toBe('INVALID_STATE');
  });

  it('publish re-checks the time: a draft whose start is now under one hour away is 422 EVENT_TIME_INVALID', async () => {
    const d = await createEv(w.c, { startAt: '2026-11-01T06:00:00.000Z', endAt: '2026-11-01T08:00:00.000Z' });
    await CommunityEvent.update(
      { startAt: new Date('2026-11-01T05:00:00Z'), endAt: new Date('2026-11-01T07:00:00Z') },
      { where: { id: d.id } },
    );
    const r = await w.c('post', `/community/events/${d.id}/publish`, { version: d.version });
    expect(r.body.code).toBe('EVENT_TIME_INVALID');
  });

  it('BR-26-37 cancel: reason 5–300; RSVPs CANCELLED; GOING, WAITLISTED and MAYBE told; completed events refused', async () => {
    const e = await publishedEv(w, { capacity: 1, maxGuestsPerRsvp: 0 });
    await rsvp(w.owner.c, e.id, { status: 'GOING' });
    await rsvp(w.tenant.c, e.id, { status: 'GOING' }); // waitlisted
    await rsvp(w.family.c, e.id, { status: 'MAYBE' });
    communityNotifyCalls.length = 0;
    const r = (await act(w.c, e.id, 'cancel', { version: e.version, reason: 'Heavy rain forecast' })).data;
    expect(r).toMatchObject({
      status: 'CANCELLED',
      confirmedHeadCount: 0,
      cancelReason: 'Heavy rain forecast',
    });
    const seen = await w.owner.c('get', `/community/events/${e.id}`);
    expect(seen.body.data).toMatchObject({
      cancelReason: 'Heavy rain forecast',
      myRsvp: { status: 'CANCELLED', invoiceId: null },
    });
    expect(await EventRsvp.count({ where: { eventId: e.id, status: 'CANCELLED' } })).toBe(3);
    const n = communityNotifyCalls.find(x => x.templateKey === 'community.event_cancelled')!;
    expect([...n.recipients].sort()).toEqual([w.owner.user.id, w.tenant.user.id, w.family.user.id].sort());
    expect(n.data).toMatchObject({ reason: 'Heavy rain forecast', feeCredited: false });
    expect(
      await AuditLog.findOne({ where: { action: 'community.event.cancelled', entityId: e.id } }),
    ).toMatchObject({ reason: 'Heavy rain forecast' });
    const done = await publishedEv(w);
    await CommunityEvent.update({ status: 'COMPLETED' }, { where: { id: done.id } });
    expect(
      (
        await w.c('post', `/community/events/${done.id}/cancel`, {
          version: done.version,
          reason: 'Too late now',
        })
      ).body.code,
    ).toBe('INVALID_STATE');
  });
});

describe('isolation, plan and suspension', () => {
  it('T26-08 every event id route answers 404 for an event of another society', async () => {
    const other = await residentSociety({ name: 'Green Park CHS', flats: 1 });
    const foreign = await CommunityEvent.create({
      societyId: other.society.id!,
      organiserUserId: other.user.id,
      title: 'Their party',
      startAt: new Date('2026-11-08T13:30:00Z'),
      endAt: new Date('2026-11-08T16:30:00Z'),
      venueType: 'CUSTOM',
      venueText: 'Their lawn',
      status: 'PUBLISHED',
    } as never);
    const rs = await EventRsvp.create({
      societyId: other.society.id!,
      eventId: foreign.id,
      userId: other.user.id,
      unitId: other.unit(1).id,
      status: 'GOING',
      respondedAt: new Date(),
    } as never);
    const id = foreign.id;
    const cases: [string, string, unknown][] = [
      ['get', `/community/events/${id}`, undefined],
      ['patch', `/community/events/${id}`, { version: 1, title: 'Hacked' }],
      ['delete', `/community/events/${id}`, undefined],
      ['post', `/community/events/${id}/publish`, { version: 1 }],
      ['post', `/community/events/${id}/submit`, { version: 1 }],
      ['post', `/community/events/${id}/withdraw`, { version: 1 }],
      ['post', `/community/events/${id}/approve`, { version: 1 }],
      ['post', `/community/events/${id}/reject`, { version: 1, note: 'Not allowed here' }],
      ['post', `/community/events/${id}/cancel`, { version: 1, reason: 'Not allowed here' }],
      ['put', `/community/events/${id}/rsvp`, { status: 'GOING' }],
      ['get', `/community/events/${id}/rsvps`, undefined],
      ['post', `/community/events/${id}/rsvps/${rs.id}/cancel`, { reason: 'Not allowed' }],
      ['get', `/community/events/${id}/photos`, undefined],
      ['post', `/community/events/${id}/photos`, { photoFileIds: [1] }],
    ];
    for (const [m, path, body] of cases) {
      const c = m === 'put' || (m === 'post' && /submit|withdraw|photos/.test(path)) ? w.owner.c : w.c;
      const r = await c(m as 'get', path, body, { headers: idem() });
      expect(r.status, `${m} ${path} ${JSON.stringify(r.body)}`).toBe(404);
    }
    expect((await CommunityEvent.findByPk(id))!.title).toBe('Their party');
  });

  it('T26-10 plan: Starter society 402 on events; gallery off 402 on photos; a fee mode without its key 402', async () => {
    await featureOff(w.sid, 'community.event_ticketing_and_contributions');
    const r = await w.c(
      'post',
      '/community/events',
      evBody({ feeMode: 'PER_HEAD', feePerHeadPaise: 25_000, feeDueDate: '2026-11-07' }),
      { headers: idem() },
    );
    expect(r.status).toBe(402);
    const e = await publishedEv(w);
    await featureOff(w.sid, 'community.photo_gallery');
    expect((await w.owner.c('get', `/community/events/${e.id}/photos`)).status).toBe(402);
    await featureOff(w.sid, 'community.events_with_rsvp');
    expect((await w.owner.c('get', '/community/events')).status).toBe(402);
  });

  it('suspended society: writes 423, reads work', async () => {
    const e = await publishedEv(w);
    await setSocietyStatus(w.sid, 'SUSPENDED');
    expect((await rsvp(w.owner.c, e.id, { status: 'GOING' })).status).toBe(423);
    expect((await w.owner.c('get', `/community/events/${e.id}`)).status).toBe(200);
  });

  it('booking port stub: a booking that turned CANCELLED is shown live on the event', async () => {
    const b = await booking(w, w.a101.id);
    const e = await publishedEv(w, { venueType: 'BOOKING', bookingId: b, venueText: undefined });
    setEventPorts({
      bookings: {
        getForLink: async () => ({
          id: b,
          amenityName: 'Clubhouse',
          unitId: w.a101.id,
          startAt: '',
          endAt: '',
          status: 'CANCELLED',
        }),
      },
    });
    expect((await w.owner.c('get', `/community/events/${e.id}`)).body.data.venue).toMatchObject({
      bookingStatus: 'CANCELLED',
      amenityName: 'Clubhouse',
    });
  });
});
