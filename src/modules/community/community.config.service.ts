import { entitlements } from '../subscriptions/subscriptions.public';
import type { FeatureKey } from '../subscriptions/subscriptions.catalogue';
import type { Ctx } from '../../types/context';
import { ENT, LIMITS, PERM, type CommunityEntitlement } from './community.constants';
import { communitySettings } from './community.settings';
import {
  activeBan,
  defaultUnitId,
  has,
  isModerator,
  roleAllowed,
  societyIdOf,
  userIdOf,
} from './community.access';

/**
 * `GET /community/config` (8.2): what the caller may do, so no screen guesses. README 2.1 has the exact JSON and D5 the reason rules.
 * `writeBlockedReason` explains a false `canWrite` (NO_PERMISSION, NO_UNIT, POSTING_RESTRICTED) or, when `canWrite` is true, a false
 * `canStartPosts` (ROLE_NOT_ALLOWED); null otherwise.
 */
export type WriteBlockedReason =
  'NO_PERMISSION' | 'NO_UNIT' | 'POSTING_RESTRICTED' | 'ROLE_NOT_ALLOWED' | null;
export interface CommunityConfigDto {
  canWrite: boolean;
  writeBlockedReason: WriteBlockedReason;
  banEndsAt: string | null;
  canStartPosts: boolean;
  canCreateEvents: boolean;
  eventsNeedApproval: boolean;
  canCreateGroups: boolean;
  groupsNeedApproval: boolean;
  postApprovalMode: string;
  listingApprovalMode: string;
  contactRequestsEnabled: boolean;
  photoGalleryEnabled: boolean;
  showFlatLabel: boolean;
  limits: {
    postBodyMax: number;
    commentBodyMax: number;
    postPhotosMax: number;
    listingPhotosMax: number;
    lostFoundPhotosMax: number;
    listingExpiryDays: number;
  };
  isModerator: boolean;
  unitIds: number[];
  defaultUnitId: number | null;
}

async function on(
  societyId: number,
  key: CommunityEntitlement,
  mode: 'read' | 'write' = 'write',
): Promise<boolean> {
  try {
    return await entitlements.isFeatureOn(societyId, key as FeatureKey, mode);
  } catch {
    return false;
  }
}

export async function getConfig(ctx: Ctx): Promise<CommunityConfigDto> {
  const sid = societyIdOf(ctx);
  const s = await communitySettings(sid);
  const unitIds = [...(ctx.unitIds ?? [])].sort((a, b) => a - b);
  const hasUnit = unitIds.length > 0;
  const [ban, eventsOn, groupsOn, contactOn, galleryOn] = await Promise.all([
    activeBan(sid, userIdOf(ctx)),
    on(sid, ENT.events),
    on(sid, ENT.groups),
    on(sid, ENT.contactRelay),
    on(sid, ENT.gallery, 'read'),
  ]);
  const createPerm = has(ctx, PERM.create);
  const canWrite = createPerm && hasUnit && !ban;
  const role = roleAllowed(ctx, s);
  const canStartPosts = canWrite && role;

  const eventsCreator = has(ctx, PERM.eventsCreate);
  const residentEvents = canStartPosts && s.residentEventsMode !== 'OFF';
  const canCreateEvents = eventsOn && !ban && (eventsCreator || residentEvents);
  const groupsAdmin = has(ctx, PERM.postsEdit);
  const residentGroups = canStartPosts && s.groupCreateMode !== 'ADMIN_ONLY';
  // the creator becomes the group's first ADMIN member, so a flat is needed even for `community.posts.edit` holders
  const canCreateGroups = groupsOn && !ban && hasUnit && (groupsAdmin || residentGroups);

  let writeBlockedReason: WriteBlockedReason = null;
  if (!createPerm) writeBlockedReason = 'NO_PERMISSION';
  else if (!hasUnit) writeBlockedReason = 'NO_UNIT';
  else if (ban) writeBlockedReason = 'POSTING_RESTRICTED';
  else if (!role) writeBlockedReason = 'ROLE_NOT_ALLOWED';

  return {
    canWrite,
    writeBlockedReason,
    banEndsAt: ban?.endsAt ? ban.endsAt.toISOString() : null,
    canStartPosts,
    canCreateEvents,
    eventsNeedApproval: canCreateEvents && !eventsCreator && s.residentEventsMode === 'APPROVAL',
    canCreateGroups,
    groupsNeedApproval: canCreateGroups && !groupsAdmin && s.groupCreateMode === 'APPROVAL',
    postApprovalMode: s.postApprovalMode,
    listingApprovalMode: s.listingApprovalMode,
    contactRequestsEnabled: contactOn,
    photoGalleryEnabled: galleryOn && s.eventGalleryDays > 0,
    showFlatLabel: s.showFlatLabel,
    limits: {
      postBodyMax: LIMITS.postBodyMax,
      commentBodyMax: LIMITS.commentBodyMax,
      postPhotosMax: LIMITS.postPhotosMax,
      listingPhotosMax: LIMITS.listingPhotosMax,
      lostFoundPhotosMax: LIMITS.lostFoundPhotosMax,
      listingExpiryDays: s.listingExpiryDays,
    },
    isModerator: isModerator(ctx),
    unitIds,
    defaultUnitId: defaultUnitId(ctx),
  };
}
