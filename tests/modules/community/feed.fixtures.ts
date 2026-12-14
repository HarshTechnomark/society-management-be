import { randomUUID } from 'node:crypto';
import { User } from '../../../src/models';
import { placeholderFiles, nextPlaceholderFileId } from '../../../src/modules/societies/societies.ports';
import { communityNotifyCalls } from '../../../src/modules/community/community.notify';
import { resetReactionThrottle } from '../../../src/modules/community/community.reactions.service';
import type { Ctx } from '../../../src/types/context';
import { events } from '../../helpers/auth';
import { memberCtx, resetResident, residentWorld } from '../../helpers/resident';
import { residentUser } from '../../helpers/residents';
import { memberOf } from '../../helpers/society-setup';

/** Part A test fixtures: the module 25 world plus Arjun (owner of A-104) and a secretary (second moderator). */
export async function feedWorld() {
  await resetResident();
  resetReactionThrottle();
  events.length = 0;
  const w = await residentWorld();
  const arjun = await residentUser(w.society, w.a104.id, { name: 'Arjun Mehta' });
  return { ...w, arjun };
}
export type FeedWorld = Awaited<ReturnType<typeof feedWorld>>;
export type C = FeedWorld['owner']['c'];

export const idem = (): Record<string, string> => ({ 'Idempotency-Key': randomUUID() });
export const newPost = (c: C, body: Record<string, unknown> | string, headers = idem()) =>
  c('post', '/community/posts', typeof body === 'string' ? { body } : body, { headers });
export const newComment = (c: C, postId: number, body: Record<string, unknown> | string) =>
  c('post', `/community/posts/${postId}/comments`, typeof body === 'string' ? { body } : body, {
    headers: idem(),
  });
export const report = (c: C, b: Record<string, unknown>) =>
  c('post', '/community/reports', { reasonCode: 'SPAM', ...b }, { headers: idem() });
export const act = (c: C, path: string, body: Record<string, unknown> = {}) =>
  c('post', `/community/moderation/${path}`, body);

/** A clean COMMUNITY_PHOTO of the uploader in the placeholder store. */
export function photo(societyId: number, ownerUserId: number): number {
  const fileId = nextPlaceholderFileId();
  placeholderFiles.set(fileId, {
    fileId,
    societyId,
    purpose: 'COMMUNITY_PHOTO',
    name: 'a.jpg',
    contentType: 'image/jpeg',
    content: Buffer.from('x'),
    ownerUserId,
    status: 'CLEAN',
  } as never);
  return fileId;
}

export const notified = (key: string) => communityNotifyCalls.filter(c => c.templateKey === key);
export const emitted = (event: string) => events.filter(e => e.event === event);

export async function secretary(w: FeedWorld) {
  return memberOf(w.society, 'secretary');
}

let seq = 0;
/**
 * `count` extra users who act through fabricated contexts (the owner's context with another user id), for concurrency tests at the service
 * level. They are real `users` rows (foreign keys) but have no membership.
 */
export async function ghostCtxs(w: FeedWorld, count: number): Promise<Ctx[]> {
  const base = await memberCtx(w.sid, w.owner.user.id);
  const rows = await User.bulkCreate(
    Array.from({ length: count }, () => {
      seq++;
      return {
        mobile: `96${String(10_000_000 + seq + Math.floor(Math.random() * 80_000_000)).padStart(8, '0')}`,
        email: null,
        name: `Ghost ${seq}`,
        status: 'ACTIVE',
      } as never;
    }),
  );
  return rows.map(u => ({
    ...base,
    requestId: `ghost-${u.id}`,
    user: { ...base.user!, id: u.id!, name: u.name },
  }));
}
