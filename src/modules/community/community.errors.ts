import {
  AppError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnprocessableError,
  type FieldError,
} from '../../utils/errors';
import { ERR, ERR_STATUS, LIMITS } from './community.constants';

/**
 * Error builders for the codes of section 12 (and the standard codes the module returns). Every part throws through these, so the
 * status, code and message stay the same across parts. `communityError(code)` covers any code of `ERR_STATUS` with a default text.
 */
const DEFAULT_TEXT: Record<string, string> = {
  COMMUNITY_NO_UNIT: 'Only residents with a flat can post in the community',
  COMMUNITY_ROLE_NOT_ALLOWED: 'Your society does not allow you to create this',
  COMMUNITY_POSTING_RESTRICTED: 'You cannot post in the community right now',
  COMMUNITY_USER_BLOCKED: 'You cannot do this',
  COMMUNITY_SELF_MODERATION: 'Another moderator must act on your own content',
  COMMUNITY_CANNOT_SANCTION_MODERATOR: 'Moderators cannot be warned or banned',
  GROUP_NOT_MEMBER: 'Join the group first',
  EVENT_RSVP_REQUIRED: 'Only people who went to the event can add photos',
  COMMUNITY_COMMENTS_LOCKED: 'Comments are turned off for this post',
  COMMUNITY_ALREADY_REPORTED: 'You have already reported this',
  COMMUNITY_SANCTION_ACTIVE: 'This resident already has an active posting ban',
  EVENT_FULL: 'This event is full',
  EVENT_RSVP_DEADLINE_PASSED: 'RSVP for this event has closed',
  EVENT_FEE_LOCKED: 'The fee has been billed; cancel and RSVP again to change it',
  EVENT_GALLERY_CLOSED: 'The gallery of this event is closed',
  LISTING_RENEW_LIMIT: 'A listing can be renewed at most twice',
  LISTING_NOT_ACTIVE: 'This listing is no longer active',
  LISTING_INTEREST_SENT: 'You already sent a request for this listing today',
  GROUP_NAME_TAKEN: 'A group with this name already exists',
  GROUP_LAST_ADMIN: 'A group needs at least one admin',
  GROUP_ALREADY_MEMBER: 'You are already a member or your request is pending',
  LOSTFOUND_CLAIM_PENDING: 'Someone has already responded to this item',
  COMMUNITY_CONTENT_BLOCKED: 'This text cannot be posted',
  COMMUNITY_REPLY_DEPTH: 'You can only reply to a comment, not to a reply',
  COMMUNITY_SELF_ACTION: 'You cannot do this on your own content',
  COMMUNITY_BLOCK_LIMIT: `You can block at most ${LIMITS.maxActiveBlocks} people`,
  COMMUNITY_PIN_LIMIT: `At most ${LIMITS.maxPinned} posts can be pinned`,
  EVENT_TIME_INVALID: 'Check the event dates and times',
  EVENT_VENUE_INVALID: 'Choose a valid venue',
  EVENT_CAPACITY_BELOW_CONFIRMED: 'Capacity cannot be lower than the people already going',
  EVENT_COLLECTION_INVALID: 'Choose a published collection of this society',
  EVENT_CHARGE_HEAD_MISSING: 'Set the event charge head in community settings first',
  LISTING_PROHIBITED_ITEM: 'This item cannot be listed in the marketplace',
  GROUP_LIMIT_REACHED: 'Your society has reached the limit of groups',
};

/** Any module-specific code of section 12 with its status; `errors` carries field details (for example `endsAt`). */
export function communityError(code: string, message?: string, errors?: FieldError[]): AppError {
  const status = ERR_STATUS[code];
  if (!status) throw new Error(`unknown community error code ${code}`);
  return new AppError(status, code, message ?? DEFAULT_TEXT[code] ?? code, errors);
}

export const notFound = (message = 'Not found'): AppError => new NotFoundError(ERR.notFound, message);
export const permissionDenied = (message?: string): AppError =>
  new ForbiddenError(ERR.permissionDenied, message ?? 'You do not have permission to do this');
export const invalidState = (message = 'This action is not allowed in the current state'): AppError =>
  new ConflictError(ERR.invalidState, message);
export const staleVersion = (): AppError =>
  new ConflictError(ERR.staleVersion, 'This item was changed by someone else. Reload and try again.');
export const duplicate = (message = 'You posted the same text a moment ago'): AppError =>
  new ConflictError(ERR.duplicate, message);

export const noUnit = (): AppError => communityError(ERR.noUnit);
export const roleNotAllowed = (message?: string): AppError => communityError(ERR.roleNotAllowed, message);
/** `403 COMMUNITY_POSTING_RESTRICTED` with `errors[0].endsAt` (ISO, or null = until lifted), BR-26-27. */
export const postingRestricted = (endsAt: Date | null): AppError =>
  communityError(ERR.postingRestricted, undefined, [
    {
      field: 'endsAt',
      message: endsAt
        ? 'Posting is restricted until this time'
        : 'Posting is restricted until a moderator lifts it',
      endsAt: endsAt ? endsAt.toISOString() : null,
    },
  ]);
export const userBlocked = (): AppError => communityError(ERR.userBlocked);
export const selfModeration = (): AppError => communityError(ERR.selfModeration);
export const selfAction = (message?: string): AppError => communityError(ERR.selfAction, message);
export const groupNotMember = (): AppError => communityError(ERR.groupNotMember);
export const contentBlocked = (field: string, message: string): AppError =>
  new UnprocessableError(ERR.contentBlocked, 'This text cannot be posted', [{ field, message }]);
export const prohibitedItem = (field: string): AppError =>
  new UnprocessableError(ERR.prohibitedItem, DEFAULT_TEXT.LISTING_PROHIBITED_ITEM!, [
    { field, message: 'Remove the prohibited item' },
  ]);
export const fileNotLinkable = (field = 'photoFileIds'): AppError =>
  new UnprocessableError(ERR.fileNotLinkable, 'This photo cannot be attached here', [
    { field, message: 'Upload the photo again' },
  ]);

/** `429 RATE_LIMITED` with `Retry-After` and `errors[0].retryAfterSeconds` (BR-26-19). */
export function rateLimited(retryAfterSeconds: number, bucket: string): AppError {
  const s = Math.max(1, Math.ceil(retryAfterSeconds));
  return new AppError(
    429,
    ERR.rateLimited,
    'Too many requests. Try again later.',
    [{ field: bucket, message: 'Limit reached', retryAfterSeconds: s }],
    { 'Retry-After': String(s) },
  );
}
