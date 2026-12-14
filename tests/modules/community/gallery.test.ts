import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, closeDb, CommunityEvent, Post } from '../../../src/models';
import { runEventComplete } from '../../../src/modules/community/community.events.jobs';
import { communityNotifyCalls } from '../../../src/modules/community/community.notify';
import { setSetting } from '../../helpers/resident';
import { eventWorld, idem, photo, publishedEv, resetEvents, rsvp, type EventWorld } from './events.helpers';

afterAll(closeDb);
let w: EventWorld;
beforeEach(async () => {
  await resetEvents();
  w = await eventWorld();
});

/** Moves a published event into the past (it ran yesterday evening); the clock stays put so the sessions stay valid. */
const intoPast = (id: number) =>
  CommunityEvent.update(
    { startAt: new Date('2026-10-31T12:30:00Z'), endAt: new Date('2026-10-31T15:30:00Z') },
    { where: { id } },
  );

/** A published event with Priya GOING that ran yesterday and was completed by the job. */
async function pastEvent(o: Record<string, unknown> = {}) {
  const e = await publishedEv(w, o);
  await rsvp(w.owner.c, e.id, { status: 'GOING' });
  await intoPast(e.id);
  expect(await runEventComplete()).toBeGreaterThanOrEqual(1);
  return e;
}
const add = (c: EventWorld['c'], id: number, body: Record<string, unknown>) =>
  c('post', `/community/events/${id}/photos`, body, { headers: idem() });

describe('event gallery (8.19, BR-26-40)', () => {
  it('T26-36 gallery open only after completion and within eventGalleryDays: before 409 GALLERY_CLOSED, after the window 409', async () => {
    const e = await publishedEv(w);
    await rsvp(w.owner.c, e.id, { status: 'GOING' });
    await intoPast(e.id); // ended, not yet completed
    const early = await add(w.owner.c, e.id, { photoFileIds: [photo(w.sid, w.owner.user.id)] });
    expect(early.status).toBe(409);
    expect(early.body.code).toBe('EVENT_GALLERY_CLOSED');
    await runEventComplete();
    const ev = await CommunityEvent.findByPk(e.id);
    expect(ev!.status).toBe('COMPLETED');
    expect((await w.owner.c('get', `/community/events/${e.id}`)).body.data.galleryOpen).toBe(true);
    const ok = await add(w.owner.c, e.id, {
      photoFileIds: [photo(w.sid, w.owner.user.id)],
      caption: 'Lovely evening',
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    // eventGalleryDays 7: completed eight days ago
    await setSetting(w.sid, 'community.eventGalleryDays', 7);
    await CommunityEvent.update({ completedAt: new Date('2026-10-24T04:30:00Z') }, { where: { id: e.id } });
    const late = await add(w.owner.c, e.id, { photoFileIds: [photo(w.sid, w.owner.user.id)] });
    expect(late.body.code, JSON.stringify(late.body)).toBe('EVENT_GALLERY_CLOSED');
    expect((await w.owner.c('get', `/community/events/${e.id}`)).body.data.galleryOpen).toBe(false);
    // reading the gallery stays possible
    expect((await w.owner.c('get', `/community/events/${e.id}/photos`)).body.data.items).toHaveLength(1);
  });

  it('only GOING attendees, the organiser and events.view may add (403 EVENT_RSVP_REQUIRED); 201 PostDto kind EVENT_PHOTO; audit', async () => {
    const e = await pastEvent();
    const maybe = await add(w.tenant.c, e.id, { photoFileIds: [photo(w.sid, w.tenant.user.id)] });
    expect(maybe.status).toBe(403);
    expect(maybe.body.code).toBe('EVENT_RSVP_REQUIRED');
    const r = await add(w.owner.c, e.id, {
      photoFileIds: [photo(w.sid, w.owner.user.id), photo(w.sid, w.owner.user.id)],
      caption: 'Rangoli and diyas',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      kind: 'EVENT_PHOTO',
      status: 'PUBLISHED',
      body: 'Rangoli and diyas',
      eventId: e.id,
      held: false,
    });
    expect(r.body.data.photos).toHaveLength(2);
    expect(r.body.data.author).toMatchObject({ displayName: 'Priya S.', isMe: true });
    expect(
      await AuditLog.count({ where: { action: 'community.post.created', entityId: r.body.data.id } }),
    ).toBe(1);
    const list = await w.tenant.c('get', `/community/events/${e.id}/photos`);
    expect(list.status).toBe(200);
    expect(list.body.data.items.map((p: any) => p.id)).toEqual([r.body.data.id]);
    expect(list.body.data).toHaveProperty('nextCursor', null);
  });

  it('validation: 1–3 unique photos, caption ≤ 300; a file of someone else 422; missing Idempotency-Key 400', async () => {
    const e = await pastEvent();
    const mine = () => photo(w.sid, w.owner.user.id);
    expect((await add(w.owner.c, e.id, { photoFileIds: [] })).status).toBe(400);
    expect((await add(w.owner.c, e.id, { photoFileIds: [mine(), mine(), mine(), mine()] })).status).toBe(400);
    const one = mine();
    expect((await add(w.owner.c, e.id, { photoFileIds: [one, one] })).status).toBe(400);
    expect((await add(w.owner.c, e.id, { photoFileIds: [mine()], caption: 'x'.repeat(301) })).status).toBe(
      400,
    );
    const foreign = await add(w.owner.c, e.id, { photoFileIds: [photo(w.sid, w.tenant.user.id)] });
    expect(foreign.status).toBeGreaterThanOrEqual(400);
    expect(foreign.status).toBeLessThan(500);
    expect(
      (await w.owner.c('post', `/community/events/${e.id}/photos`, { photoFileIds: [mine()] })).status,
    ).toBe(400);
    expect(await Post.count({ where: { eventId: e.id } })).toBe(0);
  });

  it('postApprovalMode ALL holds a gallery post (PENDING_REVIEW, held true, moderators told); FIRST_POSTS never holds photos', async () => {
    const e = await pastEvent();
    await setSetting(w.sid, 'community.postApprovalMode', 'FIRST_POSTS');
    const a = await add(w.owner.c, e.id, { photoFileIds: [photo(w.sid, w.owner.user.id)] });
    expect(a.body.data).toMatchObject({ status: 'PUBLISHED', held: false });
    await setSetting(w.sid, 'community.postApprovalMode', 'ALL');
    communityNotifyCalls.length = 0;
    const b = await add(w.owner.c, e.id, {
      photoFileIds: [photo(w.sid, w.owner.user.id)],
      caption: 'Second set',
    });
    expect(b.body.data).toMatchObject({ status: 'PENDING_REVIEW', held: true });
    expect(communityNotifyCalls.map(n => n.templateKey)).toContain('community.post_pending_review');
    // the held post is not in the gallery for others
    const list = await w.tenant.c('get', `/community/events/${e.id}/photos`);
    expect(list.body.data.items.map((p: any) => p.id)).toEqual([a.body.data.id]);
  });

  it('BR-26-40 at 200 live gallery posts the gallery is full (409); removed or deleted photo posts free their slot', async () => {
    const e = await pastEvent();
    const mk = (status: string, count: number) =>
      Post.bulkCreate(
        Array.from({ length: count }, (_, i) => ({
          societyId: w.sid,
          authorUserId: w.owner.user.id,
          authorUnitId: w.a101.id,
          kind: 'EVENT_PHOTO',
          category: 'GENERAL',
          eventId: e.id,
          body: `photo ${status} ${i}`,
          status,
          publishedAt: new Date(),
        })) as never,
      );
    await mk('PUBLISHED', 198);
    await mk('PENDING_REVIEW', 1);
    await mk('REMOVED', 2);
    await mk('DELETED', 1);
    const last = await add(w.owner.c, e.id, {
      photoFileIds: [photo(w.sid, w.owner.user.id)],
      caption: 'Last one',
    });
    expect(last.status, JSON.stringify(last.body)).toBe(201);
    const full = await add(w.owner.c, e.id, {
      photoFileIds: [photo(w.sid, w.owner.user.id)],
      caption: 'One more',
    });
    expect([full.status, full.body.code]).toEqual([409, 'EVENT_GALLERY_CLOSED']);
  });

  it('a cancelled event never opens its gallery', async () => {
    const e = await publishedEv(w);
    await w.c(
      'post',
      `/community/events/${e.id}/cancel`,
      { version: e.version, reason: 'Called off' },
      { headers: idem() },
    );
    const r = await add(w.c, e.id, { photoFileIds: [photo(w.sid, w.user.id)] });
    expect(r.body.code).toBe('EVENT_GALLERY_CLOSED');
  });
});
