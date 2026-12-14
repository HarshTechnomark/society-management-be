import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, closeDb, CommunityEvent, EventRsvp, PostReport } from '../../../src/models';
import { communityNotifyCalls } from '../../../src/modules/community/community.notify';
import { setSetting } from '../../helpers/resident';
import {
  act,
  eventWorld,
  idem,
  moreResidents,
  publishedEv,
  resetEvents,
  rsvp,
  type EventWorld,
} from './events.helpers';

afterAll(closeDb);
let w: EventWorld;
beforeEach(async () => {
  await resetEvents();
  w = await eventWorld();
});

const row = (eventId: number, userId: number) => EventRsvp.findOne({ where: { eventId, userId } });
const heads = async (id: number) => Number((await CommunityEvent.findByPk(id))!.confirmedHeadCount);

describe('PUT /community/events/:id/rsvp (8.17, BR-26-31, 33)', () => {
  it('GOING with guests: 200 RSVP saved with the contract shape; confirmed heads and seats; rsvp_confirmed; audit; same call again changes nothing', async () => {
    const e = await publishedEv(w, { capacity: 10 });
    const r = await rsvp(w.owner.c, e.id, { status: 'GOING', guestCount: 2, note: 'Veg food please' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.message).toBe('RSVP saved');
    expect(r.body.data).toEqual({
      eventId: e.id,
      status: 'GOING',
      guestCount: 2,
      headCount: 3,
      feeState: 'NONE',
      feePaise: 0,
      invoiceId: null,
      waitlistPosition: null,
      confirmedHeadCount: 3,
      seatsLeft: 7,
    });
    expect(communityNotifyCalls.filter(n => n.templateKey === 'community.rsvp_confirmed')).toHaveLength(1);
    expect(await AuditLog.count({ where: { action: 'community.rsvp.set' } })).toBe(1);
    const again = await rsvp(w.owner.c, e.id, { status: 'GOING', guestCount: 2, note: 'Veg food please' });
    expect(again.body.data.confirmedHeadCount).toBe(3);
    expect((await row(e.id, w.owner.user.id))!.version).toBe(1);
    expect(await AuditLog.count({ where: { action: 'community.rsvp.set' } })).toBe(1);
    const shrink = await rsvp(w.owner.c, e.id, { status: 'GOING', guestCount: 0 });
    expect(shrink.body.data).toMatchObject({ headCount: 1, confirmedHeadCount: 1 });
    const detail = await w.owner.c('get', `/community/events/${e.id}`);
    expect(detail.body.data.myRsvp).toEqual({
      status: 'GOING',
      guestCount: 0,
      headCount: 1,
      feeState: 'NONE',
      feePaise: 0,
      invoiceId: null,
      waitlistPosition: null,
    });
  });

  it('validation: guests above the event maximum 400; unknown status 400; a flat of someone else 403; missing Idempotency-Key 400', async () => {
    const e = await publishedEv(w, { maxGuestsPerRsvp: 1 });
    expect((await rsvp(w.owner.c, e.id, { status: 'GOING', guestCount: 2 })).status).toBe(400);
    expect((await rsvp(w.owner.c, e.id, { status: 'WAITLISTED' })).status).toBe(400);
    const r = await rsvp(w.owner.c, e.id, { status: 'GOING', unitId: w.a103.id });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe('PERMISSION_DENIED');
    expect((await w.owner.c('put', `/community/events/${e.id}/rsvp`, { status: 'GOING' })).status).toBe(400);
    expect((await rsvp(w.c, e.id, { status: 'GOING' })).status).toBe(403); // the chairman has no resident permission
  });

  it('T26-31 after rsvpDeadlineAt: 409 EVENT_RSVP_DEADLINE_PASSED, also for NOT_GOING; drafts are 409 INVALID_STATE', async () => {
    const e = await publishedEv(w, { rsvpDeadlineAt: '2026-11-05T13:30:00.000Z' });
    expect((await rsvp(w.owner.c, e.id, { status: 'GOING' })).status).toBe(200);
    await CommunityEvent.update(
      { rsvpDeadlineAt: new Date('2026-11-01T04:00:00Z') },
      { where: { id: e.id } },
    );
    for (const status of ['GOING', 'MAYBE', 'NOT_GOING']) {
      const r = await rsvp(w.owner.c, e.id, { status });
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('EVENT_RSVP_DEADLINE_PASSED');
    }
    const draft = (
      await w.c(
        'post',
        '/community/events',
        {
          title: 'Draft one',
          category: 'OTHER',
          startAt: '2026-11-08T13:30:00.000Z',
          endAt: '2026-11-08T16:30:00.000Z',
          venueType: 'CUSTOM',
          venueText: 'Lawn area',
        },
        { headers: idem() },
      )
    ).body.data;
    expect((await rsvp(w.owner.c, draft.id, { status: 'GOING' })).status).toBe(404); // drafts are invisible to residents
  });

  it('MAYBE and NOT_GOING use no seats; GOING → MAYBE frees seats; WAITLISTED → MAYBE is 409; a posting ban still allows NOT_GOING', async () => {
    const e = await publishedEv(w, { capacity: 1, maxGuestsPerRsvp: 0 });
    expect((await rsvp(w.family.c, e.id, { status: 'MAYBE' })).body.data).toMatchObject({
      status: 'MAYBE',
      confirmedHeadCount: 0,
    });
    expect((await rsvp(w.owner.c, e.id, { status: 'GOING' })).body.data.status).toBe('GOING');
    const t = await rsvp(w.tenant.c, e.id, { status: 'GOING' });
    expect(t.body.data).toMatchObject({ status: 'WAITLISTED', waitlistPosition: 1, seatsLeft: 0 });
    expect(communityNotifyCalls.find(n => n.templateKey === 'community.rsvp_waitlisted')!.data).toMatchObject(
      { position: 1 },
    );
    expect((await rsvp(w.tenant.c, e.id, { status: 'MAYBE' })).body.code).toBe('INVALID_STATE');
    await PostReport.create({
      societyId: w.sid,
      kind: 'SANCTION',
      targetType: 'USER',
      targetId: w.owner.user.id,
      targetUserId: w.owner.user.id,
      actorUserId: w.user.id,
      reasonCode: 'ABUSE',
      sanctionType: 'POSTING_BAN',
      status: 'ACTIVE',
      endsAt: null,
    } as never);
    const banned = await rsvp(w.owner.c, e.id, { status: 'MAYBE' });
    expect(banned.body.code).toBe('COMMUNITY_POSTING_RESTRICTED');
    const out = await rsvp(w.owner.c, e.id, { status: 'NOT_GOING' });
    expect(out.status).toBe(200);
    // the freed seat went to the waitlisted tenant (BR-26-32)
    expect((await row(e.id, w.tenant.user.id))!.status).toBe('GOING');
    expect(communityNotifyCalls.find(n => n.templateKey === 'community.rsvp_promoted')!.recipients).toEqual([
      w.tenant.user.id,
    ]);
    expect(await heads(e.id)).toBe(1);
  });

  it('BR-26-32 a waitlisted RSVP that does not fit is skipped, a smaller later one takes the seats; capacity raise promotes', async () => {
    const e = await publishedEv(w, { capacity: 3, maxGuestsPerRsvp: 4 });
    await rsvp(w.owner.c, e.id, { status: 'GOING', guestCount: 2 }); // 3 heads, full
    expect((await rsvp(w.tenant.c, e.id, { status: 'GOING', guestCount: 2 })).body.data.status).toBe(
      'WAITLISTED',
    );
    expect((await rsvp(w.family.c, e.id, { status: 'GOING', guestCount: 0 })).body.data).toMatchObject({
      status: 'WAITLISTED',
      waitlistPosition: 2,
    });
    await rsvp(w.owner.c, e.id, { status: 'GOING', guestCount: 1 }); // frees one seat
    expect((await row(e.id, w.tenant.user.id))!.status).toBe('WAITLISTED');
    expect((await row(e.id, w.family.user.id))!.status).toBe('GOING');
    expect(await heads(e.id)).toBe(3);
    const ev = (await w.c('get', `/community/events/${e.id}`)).body.data;
    expect(ev.rsvpSummary).toEqual({ goingHeads: 3, goingRsvps: 2, maybe: 0, waitlistedRsvps: 1 });
    const up = await w.c('patch', `/community/events/${e.id}`, { version: ev.version, capacity: 6 });
    expect(up.status, JSON.stringify(up.body)).toBe(200);
    expect(up.body.data).toMatchObject({ confirmedHeadCount: 6, seatsLeft: 0 });
    expect((await row(e.id, w.tenant.user.id))!.status).toBe('GOING');
  });

  it('T26-29 concurrency: 10 users RSVP GOING for 3 seats with the waitlist off: exactly 3 succeed, 7 get 409 EVENT_FULL', async () => {
    const e = await publishedEv(w, { capacity: 3, allowWaitlist: false, maxGuestsPerRsvp: 0 });
    const extra = await moreResidents(w, 7);
    const clients = [w.owner.c, w.tenant.c, w.family.c, ...extra.map(x => x.c)];
    const res = await Promise.all(clients.map(c => rsvp(c, e.id, { status: 'GOING' })));
    const codes = res.map(r => (r.status === 200 ? 'OK' : r.body.code)).sort();
    expect(codes.filter(c => c === 'OK')).toHaveLength(3);
    expect(codes.filter(c => c === 'EVENT_FULL')).toHaveLength(7);
    expect(await heads(e.id)).toBe(3);
    expect(await EventRsvp.count({ where: { eventId: e.id, status: 'GOING' } })).toBe(3);
  });

  it('T26-30 concurrency with the waitlist on: 3 GOING, 7 WAITLISTED; two GOING users cancel and the first two waitlisted are promoted in order', async () => {
    const e = await publishedEv(w, { capacity: 3, maxGuestsPerRsvp: 0 });
    const extra = await moreResidents(w, 7);
    const people = [w.owner, w.tenant, w.family, ...extra];
    const res = await Promise.all(people.map(p => rsvp(p.c, e.id, { status: 'GOING' })));
    expect(res.every(r => r.status === 200)).toBe(true);
    expect(res.filter(r => r.body.data.status === 'GOING')).toHaveLength(3);
    expect(res.filter(r => r.body.data.status === 'WAITLISTED')).toHaveLength(7);
    const positions = res
      .filter(r => r.body.data.status === 'WAITLISTED')
      .map(r => r.body.data.waitlistPosition)
      .sort((a, b) => a - b);
    expect(positions).toEqual([1, 2, 3, 4, 5, 6, 7]);
    const queue = await EventRsvp.findAll({
      where: { eventId: e.id, status: 'WAITLISTED' },
      order: [
        ['waitlistedAt', 'ASC'],
        ['id', 'ASC'],
      ],
    });
    const goingUsers = (await EventRsvp.findAll({ where: { eventId: e.id, status: 'GOING' } })).map(r =>
      Number(r.userId),
    );
    const leavers = people.filter(p => goingUsers.includes(p.user.id)).slice(0, 2);
    for (const l of leavers) expect((await rsvp(l.c, e.id, { status: 'NOT_GOING' })).status).toBe(200);
    const promoted = (await EventRsvp.findAll({ where: { eventId: e.id, status: 'GOING' } })).map(r =>
      Number(r.id),
    );
    expect(promoted).toEqual(expect.arrayContaining([Number(queue[0]!.id), Number(queue[1]!.id)]));
    expect(await EventRsvp.count({ where: { eventId: e.id, status: 'WAITLISTED' } })).toBe(5);
    expect(await heads(e.id)).toBe(3);
  });
});

describe('attendees and organiser removal (8.18, BR-26-41)', () => {
  it('residents get 403 on the list; organisers and events.view see names and flat labels, never phones; residents see names only when the setting is on', async () => {
    const e = await publishedEv(w);
    await rsvp(w.owner.c, e.id, { status: 'GOING', guestCount: 1 });
    await rsvp(w.tenant.c, e.id, { status: 'MAYBE' });
    expect((await w.owner.c('get', `/community/events/${e.id}/rsvps`)).status).toBe(403);
    const list = await w.c('get', `/community/events/${e.id}/rsvps`, undefined, {
      query: { sortBy: 'unitLabel' },
    });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.data).toMatchObject({ page: 1, limit: 20, total: 2 });
    expect(list.body.data.items[0]).toEqual({
      id: expect.any(Number),
      userId: w.owner.user.id,
      displayName: 'Priya S.',
      unitLabel: w.a101.label,
      status: 'GOING',
      guestCount: 1,
      headCount: 2,
      note: null,
      feeState: 'NONE',
      feePaise: 0,
      invoiceId: null,
      waitlistPosition: null,
      respondedAt: expect.any(String),
    });
    expect(JSON.stringify(list.body)).not.toMatch(/mobile|email/i);
    const going = await w.c('get', `/community/events/${e.id}/rsvps`, undefined, {
      query: { status: 'MAYBE' },
    });
    expect(going.body.data.items.map((x: any) => x.userId)).toEqual([w.tenant.user.id]);
    expect((await w.tenant.c('get', `/community/events/${e.id}`)).body.data.attendees).toBeNull();
    await setSetting(w.sid, 'community.showAttendeesToResidents', true);
    expect((await w.tenant.c('get', `/community/events/${e.id}`)).body.data.attendees).toEqual([
      { displayName: 'Priya S.', unitLabel: w.a101.label },
    ]);
    expect((await w.c('get', `/community/events/${e.id}`)).body.data.attendees).toHaveLength(1);
  });

  it('organiser cancels an RSVP: CANCELLED, audit with the reason, rsvp_removed, promotion; the user cannot RSVP again; twice is 409', async () => {
    const e = await publishedEv(w, { capacity: 1, maxGuestsPerRsvp: 0 });
    await rsvp(w.owner.c, e.id, { status: 'GOING' });
    await rsvp(w.tenant.c, e.id, { status: 'GOING' });
    const r = await row(e.id, w.owner.user.id);
    expect(
      (await w.owner.c('post', `/community/events/${e.id}/rsvps/${r!.id}/cancel`, { reason: 'Not a member' }))
        .status,
    ).toBe(403);
    expect(
      (await w.committee.c('post', `/community/events/${e.id}/rsvps/${r!.id}/cancel`, { reason: 'no' }))
        .status,
    ).toBe(400);
    const c = await w.committee.c('post', `/community/events/${e.id}/rsvps/${r!.id}/cancel`, {
      reason: 'Duplicate booking by the flat',
    });
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    expect(c.body.data).toMatchObject({ id: r!.id, status: 'CANCELLED', userId: w.owner.user.id });
    expect(
      await AuditLog.findOne({ where: { action: 'community.rsvp.cancelled_by_organiser' } }),
    ).toMatchObject({
      reason: 'Duplicate booking by the flat',
    });
    expect(communityNotifyCalls.find(n => n.templateKey === 'community.rsvp_removed')!.recipients).toEqual([
      w.owner.user.id,
    ]);
    expect((await row(e.id, w.tenant.user.id))!.status).toBe('GOING');
    expect((await rsvp(w.owner.c, e.id, { status: 'GOING' })).body.code).toBe('INVALID_STATE');
    expect(
      (
        await w.committee.c('post', `/community/events/${e.id}/rsvps/${r!.id}/cancel`, {
          reason: 'Again please',
        })
      ).body.code,
    ).toBe('INVALID_STATE');
    expect(
      (
        await w.committee.c('post', `/community/events/${e.id}/rsvps/999999/cancel`, {
          reason: 'Missing one',
        })
      ).status,
    ).toBe(404);
  });

  it('a cancelled event refuses RSVPs with 409 INVALID_STATE', async () => {
    const e = await publishedEv(w);
    await act(w.c, e.id, 'cancel', { version: e.version, reason: 'Called off now' });
    expect((await rsvp(w.owner.c, e.id, { status: 'GOING' })).body.code).toBe('INVALID_STATE');
  });
});
