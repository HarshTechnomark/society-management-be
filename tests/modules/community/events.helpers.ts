import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { sequelize } from '../../../src/models';
import { registerCommunityEvents } from '../../../src/modules/community/community.events.wire';
import { setEventPorts } from '../../../src/modules/community/community.events.ports';
import { placeholderFiles, nextPlaceholderFileId } from '../../../src/modules/societies/societies.ports';
import { resetQueueState } from '../../../src/lib/queue';
import { resetRateLimits } from '../../../src/middlewares/rateLimit.middleware';
import { as, login, resetLogins } from '../../helpers/access';
import { memberOf } from '../../helpers/society-setup';
import { residentUser } from '../../helpers/residents';
import { resetResident, residentWorld, type World } from '../../helpers/resident';

/** Part B (events) fixtures. Clock: 2026-11-01 04:30Z (10:00 IST), frozen by `resetResident`. */
export const idem = (): Record<string, string> => ({ 'Idempotency-Key': randomUUID() });
export type Client = World['owner']['c'];

export async function resetEvents(): Promise<void> {
  await resetResident();
  setEventPorts();
  resetQueueState();
  registerCommunityEvents();
}

/** Sky Heights (PREMIUM) with owner Priya (A-101, A-102), tenant Tara (A-103), family Meena (A-101), the chairman `c` and a committee member. */
export async function eventWorld(plan: 'STARTER' | 'STANDARD' | 'PREMIUM' = 'PREMIUM') {
  const w = await residentWorld(plan);
  const committee = await memberOf(w.society, 'committee_member');
  return { ...w, committee };
}
export type EventWorld = Awaited<ReturnType<typeof eventWorld>>;

/** More residents (OWNER links on A-104 by default) with resident-app clients. */
export async function moreResidents(w: EventWorld, n: number, unitId = w.a104.id) {
  const out: { user: { id: number }; c: Client }[] = [];
  for (let i = 0; i < n; i++) {
    const u = await residentUser(w.society, unitId, {
      relation: i === 0 ? 'OWNER' : 'CO_OWNER',
      name: `Guest${i} Resident`,
    });
    out.push(u as never);
  }
  resetLogins();
  for (const u of out) {
    await resetRateLimits(); // OTP sign-in limits per address
    u.c = as(await login(u.user as never, { app: 'RESIDENT', societyId: w.sid }), 'RESIDENT');
  }
  return out;
}

export const evBody = (o: Record<string, unknown> = {}) => ({
  title: 'Diwali Get-together',
  category: 'FESTIVAL',
  startAt: '2026-11-08T13:30:00.000Z',
  endAt: '2026-11-08T16:30:00.000Z',
  venueType: 'CUSTOM',
  venueText: 'Clubhouse lawn',
  ...o,
});

export async function createEv(c: Client, o: Record<string, unknown> = {}, status = 201) {
  const r = await c('post', '/community/events', evBody(o), { headers: idem() });
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  return r.body.data;
}

export async function act(
  c: Client,
  id: number,
  action: string,
  body: Record<string, unknown>,
  status = 200,
) {
  const r = await c('post', `/community/events/${id}/${action}`, body, { headers: idem() });
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  return r.body;
}

/** A PUBLISHED official event of the chairman. */
export async function publishedEv(w: EventWorld, o: Record<string, unknown> = {}) {
  const d = await createEv(w.c, o);
  return (await act(w.c, d.id, 'publish', { version: d.version })).data;
}

export const rsvp = (c: Client, id: number, body: Record<string, unknown>) =>
  c('put', `/community/events/${id}/rsvp`, body, { headers: idem() });

/** A CLEAN `COMMUNITY_PHOTO` placeholder file uploaded by `userId`. */
export function photo(societyId: number, userId: number): number {
  const fileId = nextPlaceholderFileId();
  placeholderFiles.set(fileId, {
    fileId,
    societyId,
    purpose: 'COMMUNITY_PHOTO',
    name: 'a.jpg',
    contentType: 'image/jpeg',
    content: Buffer.from('x'),
    ownerUserId: userId,
    status: 'CLEAN',
  } as never);
  return fileId;
}

export const loc = async (c: Client, name = 'Clubhouse') => {
  const r = await c(
    'post',
    '/locations',
    { parentId: null, nodeType: 'AREA', areaType: 'GARDEN', name },
    { headers: idem() },
  );
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.data.id as number;
};

/** Raw SQL replacements format a Date in the process time zone: send UTC text. */
export const utc = (iso: string) => new Date(iso).toISOString().slice(0, 23).replace('T', ' ');

/** A raw module 18 booking (amenity + booking rows; module 18 owns the create flow). */
export async function booking(
  w: EventWorld,
  unitId: number,
  o: { start?: string; end?: string; status?: string; nodeId?: number } = {},
): Promise<number> {
  const nodeId = o.nodeId ?? (await loc(w.c, `Hall ${Math.random()}`));
  const [aid] = await sequelize.query(
    `INSERT INTO amenities (societyId, name, amenityType, locationNodeId, capacity, openingHours, slotGranularityMinutes,
       minDurationMinutes, maxDurationMinutes, createdAt, updatedAt)
     VALUES (?, ?, 'CLUBHOUSE', ?, 50, '[]', 30, 30, 480, NOW(3), NOW(3))`,
    { replacements: [w.sid, `Clubhouse ${Math.random()}`, nodeId] },
  );
  const [bid] = await sequelize.query(
    `INSERT INTO bookings (societyId, bookingNo, amenityId, bookedFor, unitId, bookedByUserId, bookerRelation, localDate, startAt, endAt,
       blockEndAt, slotLabel, isExclusive, status, pricingModel, paymentMode, priceSnapshot, createdAt, updatedAt)
     VALUES (?, ?, ?, 'UNIT', ?, ?, 'OWNER', '2026-11-08', ?, ?, ?, 'slot', 1, ?, 'FREE', 'NONE', '{}', NOW(3), NOW(3))`,
    {
      replacements: [
        w.sid,
        `BK-${Math.floor(Math.random() * 1e9)}`,
        aid,
        unitId,
        w.owner.user.id,
        utc(o.start ?? '2026-11-08T12:30:00Z'),
        utc(o.end ?? '2026-11-08T17:30:00Z'),
        utc(o.end ?? '2026-11-08T17:30:00Z'),
        o.status ?? 'CONFIRMED',
      ],
    },
  );
  return Number(bid);
}
