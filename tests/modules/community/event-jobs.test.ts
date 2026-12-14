import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, closeDb, CommunityEvent, EventRsvp, sequelize } from '../../../src/models';
import { drainQueues } from '../../../src/lib/queue';
import {
  runEventComplete,
  runEventReminders,
  runWaitlistSweep,
} from '../../../src/modules/community/community.events.jobs';
import { communityNotifyCalls } from '../../../src/modules/community/community.notify';
import { featureOff } from '../../helpers/society-setup';
import { setSetting, setSocietyStatus } from '../../helpers/resident';
import { booking, eventWorld, publishedEv, resetEvents, rsvp, type EventWorld } from './events.helpers';

afterAll(closeDb);
let w: EventWorld;
beforeEach(async () => {
  await resetEvents();
  w = await eventWorld();
});
const at = (iso: string) => new Date(iso);
const sent = (key: string) => communityNotifyCalls.filter(n => n.templateKey === key);

describe('community:event-complete (9.1)', () => {
  it('PUBLISHED events past endAt become COMPLETED (version +1, system audit); drafts and future events stay; re-run is a no-op', async () => {
    const e = await publishedEv(w);
    const future = await publishedEv(w, {
      title: 'Later event',
      startAt: '2026-11-20T13:30:00.000Z',
      endAt: '2026-11-20T16:30:00.000Z',
    });
    expect(await runEventComplete(at('2026-11-08T16:00:00Z'))).toBe(0);
    expect(await runEventComplete(at('2026-11-08T16:31:00Z'))).toBe(1);
    const row = (await CommunityEvent.findByPk(e.id))!;
    expect(row).toMatchObject({ status: 'COMPLETED', version: e.version + 1 });
    expect(row.completedAt!.toISOString()).toBe('2026-11-08T16:31:00.000Z');
    expect((await CommunityEvent.findByPk(future.id))!.status).toBe('PUBLISHED');
    expect(await AuditLog.count({ where: { action: 'community.event.completed', entityId: e.id } })).toBe(1);
    expect(await runEventComplete(at('2026-11-08T16:45:00Z'))).toBe(0);
  });

  it('a suspended society or a plan without events is skipped', async () => {
    const e = await publishedEv(w);
    await setSocietyStatus(w.sid, 'SUSPENDED');
    expect(await runEventComplete(at('2026-11-09T00:00:00Z'))).toBe(0);
    await setSocietyStatus(w.sid, 'ACTIVE');
    await featureOff(w.sid, 'community.events_with_rsvp');
    expect(await runEventComplete(at('2026-11-09T00:00:00Z'))).toBe(0);
    expect((await CommunityEvent.findByPk(e.id))!.status).toBe('PUBLISHED');
  });
});

describe('community:event-reminders (BR-26-39)', () => {
  it('GOING users get one reminder eventReminderHours before the start; MAYBE users none; 0 turns reminders off', async () => {
    const e = await publishedEv(w);
    await rsvp(w.owner.c, e.id, { status: 'GOING' });
    await rsvp(w.tenant.c, e.id, { status: 'MAYBE' });
    communityNotifyCalls.length = 0;
    await setSetting(w.sid, 'community.eventReminderHours', 0);
    expect(await runEventReminders(at('2026-11-08T10:00:00Z'))).toBe(0);
    await setSetting(w.sid, 'community.eventReminderHours', 24);
    expect(await runEventReminders(at('2026-11-07T10:00:00Z'))).toBe(0); // 27.5 h before
    expect(await runEventReminders(at('2026-11-07T14:00:00Z'))).toBe(1);
    expect(await runEventReminders(at('2026-11-07T14:15:00Z'))).toBe(0);
    const r = sent('community.event_reminder');
    expect(r).toHaveLength(1);
    expect(r[0]!.recipients).toEqual([w.owner.user.id]);
    expect(r[0]!.data).toMatchObject({
      title: 'Diwali Get-together',
      venueName: 'Clubhouse lawn',
      eventId: e.id,
    });
    expect((await CommunityEvent.findByPk(e.id))!.reminderSentAt).not.toBeNull();
  });

  it('a linked booking that is no longer CONFIRMED tells the organiser once (event_venue_problem); CONFIRMED stays quiet', async () => {
    const b = await booking(w, w.a101.id);
    const e = await publishedEv(w, { venueType: 'BOOKING', bookingId: b, venueText: undefined });
    communityNotifyCalls.length = 0;
    expect(await runEventReminders(at('2026-11-02T10:00:00Z'))).toBe(0);
    await sequelize.query(`UPDATE bookings SET status = 'CANCELLED' WHERE id = ?`, { replacements: [b] });
    expect(await runEventReminders(at('2026-11-02T10:15:00Z'))).toBe(1);
    expect(await runEventReminders(at('2026-11-02T10:30:00Z'))).toBe(0);
    const v = sent('community.event_venue_problem');
    expect(v).toHaveLength(1);
    expect(v[0]!.recipients).toEqual([w.user.id]);
    expect(v[0]!.data).toMatchObject({ bookingStatus: 'CANCELLED', eventId: e.id });
  });
});

describe('community:waitlist-sweep and fan-out (9.1)', () => {
  it('the sweep promotes waitlisted RSVPs when seats are free (e.g. after a raw capacity change)', async () => {
    const e = await publishedEv(w, { capacity: 1, maxGuestsPerRsvp: 0 });
    await rsvp(w.owner.c, e.id, { status: 'GOING' });
    await rsvp(w.tenant.c, e.id, { status: 'GOING' });
    await CommunityEvent.update({ capacity: 2 }, { where: { id: e.id } });
    expect(await runWaitlistSweep(at('2026-11-02T00:00:00Z'))).toBe(1);
    expect((await EventRsvp.findOne({ where: { eventId: e.id, userId: w.tenant.user.id } }))!.status).toBe(
      'GOING',
    );
    expect(await runWaitlistSweep(at('2026-11-02T00:10:00Z'))).toBe(0);
  });

  it('publishing a BUILDING event notifies that building audience; a time change tells GOING and WAITLISTED users', async () => {
    communityNotifyCalls.length = 0;
    const e = await publishedEv(w, {
      audience: 'BUILDING',
      buildingId: w.buildingId,
      capacity: 1,
      maxGuestsPerRsvp: 0,
    });
    await drainQueues();
    const pub = sent('community.event_published');
    expect(pub).toHaveLength(1);
    expect(pub[0]!.recipients).toEqual([{ audience: { type: 'BUILDINGS', ids: [w.buildingId] } }]);
    await rsvp(w.owner.c, e.id, { status: 'GOING' });
    await rsvp(w.tenant.c, e.id, { status: 'GOING' });
    await rsvp(w.family.c, e.id, { status: 'MAYBE' });
    const p = await w.c('patch', `/community/events/${e.id}`, {
      version: e.version,
      venueText: 'Terrace, tower A',
    });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    await drainQueues();
    const upd = sent('community.event_updated');
    expect(upd).toHaveLength(1);
    expect([...(upd[0]!.recipients as number[])].sort()).toEqual([w.owner.user.id, w.tenant.user.id].sort());
  });
});
