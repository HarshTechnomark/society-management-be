import type { Transaction } from 'sequelize';
import { emitToRoom } from '../../lib/realtime';
import type { Ctx } from '../../types/context';
import { ENT, PERM } from './community.constants';

/**
 * Realtime of module 26 (9.4). NEW rooms of module 01: `society:<id>:community` and `group:<groupId>`; the module also emits to the
 * existing `society:<id>:admin` and `user:<userId>` rooms. Payloads carry ids, states and counts only (BR-26-63): never text, names or
 * photos. Always emit after commit (`emitAfterCommit`).
 */
export const ROOM = {
  community: (societyId: number) => `society:${Number(societyId)}:community`,
  group: (groupId: number) => `group:${Number(groupId)}`,
  admin: (societyId: number) => `society:${Number(societyId)}:admin`,
  user: (userId: number) => `user:${Number(userId)}`,
} as const;

/** Event names of the 9.4 table. */
export const RT = {
  postCreated: 'community.post.created',
  postUpdated: 'community.post.updated',
  postRemoved: 'community.post.removed',
  commentCreated: 'community.comment.created',
  reactionChanged: 'community.reaction.changed',
  eventChanged: 'community.event.changed',
  listingChanged: 'community.listing.changed',
  lostFoundChanged: 'community.lostfound.changed',
  groupChanged: 'community.group.changed',
  moderationChanged: 'community.moderation.changed',
  restrictionChanged: 'community.restriction.changed',
} as const;

type Payload = Record<string, string | number | boolean | null>;
/** Payload values are ids, enum states, counts, booleans or ISO times only (BR-26-63). */
export function emitAfterCommit(
  t: Transaction | null | undefined,
  room: string,
  event: string,
  payload: Payload,
): void {
  if (t) t.afterCommit(() => emitToRoom(room, event, payload));
  else emitToRoom(room, event, payload);
}

/**
 * Join rule of the two NEW rooms (9.4; T26-54), for module 01's socket server: `society:<id>:community` needs an active membership of that
 * society (the ctx society), `resident.community.view` or `community.posts.view`, and the `community.community_feed` plan feature;
 * `group:<groupId>` needs an ACTIVE membership of the group or `community.posts.view`. Returns false for any other room.
 */
export async function canJoinCommunityRoom(
  ctx: Ctx,
  room: string,
  deps: {
    featureOn: (societyId: number, key: string) => Promise<boolean>;
    groupAccess: (groupId: number) => Promise<{ societyId: number; activeMember: boolean } | null>;
  },
): Promise<boolean> {
  const sid = ctx.society?.id;
  if (!sid || !ctx.user) return false;
  const viewer = !!ctx.permissions?.has(PERM.view) || !!ctx.permissions?.has(PERM.postsView);
  const c = /^society:(\d+):community$/.exec(room);
  if (c) return Number(c[1]) === sid && viewer && (await deps.featureOn(sid, ENT.feed));
  const g = /^group:(\d+)$/.exec(room);
  if (g) {
    const access = await deps.groupAccess(Number(g[1]));
    if (!access || access.societyId !== sid) return false;
    return access.activeMember || !!ctx.permissions?.has(PERM.postsView);
  }
  return false;
}
