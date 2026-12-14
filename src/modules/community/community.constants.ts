/**
 * Module 26 constants (spec sections 2, 5, 7, 9, 10, 12). Shared by every part: add new keys at the end of the part's block only.
 */

// ------------------------------------------------------------------ permissions (2.1) and entitlements (2.2)
export const PERM = {
  view: 'resident.community.view',
  create: 'resident.community.create',
  postsView: 'community.posts.view',
  postsEdit: 'community.posts.edit',
  postsDelete: 'community.posts.delete',
  postsApprove: 'community.posts.approve',
  eventsView: 'community.events.view',
  eventsCreate: 'community.events.create',
  eventsEdit: 'community.events.edit',
  eventsDelete: 'community.events.delete',
} as const;
export type CommunityPermission = (typeof PERM)[keyof typeof PERM];

export const ENT = {
  feed: 'community.community_feed',
  moderation: 'community.moderation_and_safety_layer',
  events: 'community.events_with_rsvp',
  eventTicketing: 'community.event_ticketing_and_contributions',
  festivalCollection: 'community.festival_event_with_contributions',
  gallery: 'community.photo_gallery',
  marketplace: 'community.marketplace_and_classifieds',
  lostFound: 'community.lost_and_found',
  groups: 'community.interest_groups_and_clubs',
  contactRelay: 'community.contact_privacy_relay',
} as const;
export type CommunityEntitlement = (typeof ENT)[keyof typeof ENT];

// ------------------------------------------------------------------ enums (7, "Enum summary"), spelled exactly as the CHECKs
export const POST_CATEGORIES = ['GENERAL', 'RECOMMENDATION', 'SAFETY_ALERT', 'CELEBRATION'] as const;
export type PostCategory = (typeof POST_CATEGORIES)[number];
export const POST_KINDS = ['POST', 'EVENT_PHOTO'] as const;
export type PostKind = (typeof POST_KINDS)[number];
export const CONTENT_STATUSES = ['PENDING_REVIEW', 'PUBLISHED', 'HIDDEN', 'REMOVED', 'DELETED'] as const;
export type ContentStatus = (typeof CONTENT_STATUSES)[number];
export const STATUS_REASONS = [
  'REPORTS',
  'MODERATOR',
  'SOCIETY_WORD',
  'APPROVAL_MODE',
  'FIRST_POSTS',
  'AUTHOR_EDIT',
] as const;
export type StatusReason = (typeof STATUS_REASONS)[number];
export const REACTIONS = ['LIKE', 'LOVE', 'CELEBRATE', 'THANKS', 'SUPPORT'] as const;
export type Reaction = (typeof REACTIONS)[number];
/** Reasons a resident may pick (BR-26-21); REPEAT_VIOLATION is for sanctions only. */
export const REPORT_REASONS = [
  'SPAM',
  'ABUSE',
  'HARASSMENT',
  'SCAM',
  'UNSAFE',
  'PRIVACY',
  'PROHIBITED_ITEM',
  'MISLEADING',
  'OTHER',
] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];
export const SANCTION_REASONS = [...REPORT_REASONS, 'REPEAT_VIOLATION'] as const;
export type SanctionReason = (typeof SANCTION_REASONS)[number];
export const REPORT_TARGETS = ['POST', 'COMMENT', 'LISTING', 'LOST_FOUND', 'USER'] as const;
export type ReportTarget = (typeof REPORT_TARGETS)[number];
export const LEDGER_KINDS = ['REPORT', 'BLOCK', 'SANCTION'] as const;
export type LedgerKind = (typeof LEDGER_KINDS)[number];
export const LEDGER_STATUSES = ['OPEN', 'UPHELD', 'DISMISSED', 'ACTIVE', 'LIFTED', 'EXPIRED'] as const;
export type LedgerStatus = (typeof LEDGER_STATUSES)[number];
export const SANCTION_TYPES = ['WARNING', 'POSTING_BAN'] as const;
export type SanctionType = (typeof SANCTION_TYPES)[number];

export const EVENT_CATEGORIES = [
  'FESTIVAL',
  'CULTURAL',
  'SPORTS',
  'KIDS',
  'WELLNESS',
  'MEETUP',
  'WORKSHOP',
  'OTHER',
] as const;
export type EventCategory = (typeof EVENT_CATEGORIES)[number];
export const EVENT_STATUSES = ['DRAFT', 'PENDING_REVIEW', 'PUBLISHED', 'CANCELLED', 'COMPLETED'] as const;
export type EventStatus = (typeof EVENT_STATUSES)[number];
export const VENUE_TYPES = ['LOCATION', 'BOOKING', 'CUSTOM'] as const;
export type VenueType = (typeof VENUE_TYPES)[number];
export const EVENT_AUDIENCES = ['ALL', 'OWNERS', 'TENANTS', 'BUILDING', 'GROUP'] as const;
export type EventAudience = (typeof EVENT_AUDIENCES)[number];
export const FEE_MODES = ['NONE', 'COLLECTION', 'PER_HEAD'] as const;
export type FeeMode = (typeof FEE_MODES)[number];
export const RSVP_STATUSES = ['GOING', 'MAYBE', 'NOT_GOING', 'WAITLISTED', 'CANCELLED'] as const;
export type RsvpStatus = (typeof RSVP_STATUSES)[number];
export const FEE_STATES = ['NONE', 'BILLED', 'CREDITED', 'CANCELLED'] as const;
export type FeeState = (typeof FEE_STATES)[number];

export const LISTING_TYPES = ['SELL', 'BUY', 'FREE'] as const;
export type ListingType = (typeof LISTING_TYPES)[number];
export const LISTING_CATEGORIES = [
  'FURNITURE',
  'ELECTRONICS',
  'APPLIANCES',
  'BOOKS',
  'KIDS',
  'CLOTHING',
  'SPORTS',
  'PLANTS',
  'OTHER',
] as const;
export type ListingCategory = (typeof LISTING_CATEGORIES)[number];
export const ITEM_CONDITIONS = ['NEW', 'LIKE_NEW', 'GOOD', 'FAIR'] as const;
export type ItemCondition = (typeof ITEM_CONDITIONS)[number];
export const CONTACT_MODES = ['FLAT_LABEL', 'CONTACT_REQUEST'] as const;
export type ContactMode = (typeof CONTACT_MODES)[number];
export const LISTING_STATUSES = [
  'PENDING_REVIEW',
  'ACTIVE',
  'SOLD',
  'EXPIRED',
  'HIDDEN',
  'REMOVED',
  'DELETED',
] as const;
export type ListingStatus = (typeof LISTING_STATUSES)[number];

export const GROUP_CATEGORIES = [
  'SPORTS',
  'KIDS',
  'SENIORS',
  'HOBBY',
  'CULTURAL',
  'WELLNESS',
  'PARENTS',
  'OTHER',
] as const;
export type GroupCategory = (typeof GROUP_CATEGORIES)[number];
export const JOIN_POLICIES = ['OPEN', 'CLOSED'] as const;
export type JoinPolicy = (typeof JOIN_POLICIES)[number];
export const GROUP_STATUSES = ['PENDING_REVIEW', 'ACTIVE', 'ARCHIVED', 'REJECTED'] as const;
export type GroupStatus = (typeof GROUP_STATUSES)[number];
export const MEMBER_ROLES = ['ADMIN', 'MEMBER'] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];
export const MEMBER_STATUSES = ['PENDING', 'ACTIVE', 'REJECTED', 'LEFT', 'REMOVED'] as const;
export type MemberStatus = (typeof MEMBER_STATUSES)[number];

export const LOST_FOUND_KINDS = ['LOST', 'FOUND'] as const;
export type LostFoundKind = (typeof LOST_FOUND_KINDS)[number];
export const LOST_FOUND_CATEGORIES = [
  'KEYS',
  'WALLET',
  'PHONE',
  'BAG',
  'DOCUMENTS',
  'PET',
  'JEWELLERY',
  'CLOTHING',
  'TOYS',
  'OTHER',
] as const;
export type LostFoundCategory = (typeof LOST_FOUND_CATEGORIES)[number];
export const LOST_FOUND_STATUSES = [
  'OPEN',
  'CLAIM_PENDING',
  'CLAIM_ACCEPTED',
  'RETURNED',
  'CLOSED',
  'EXPIRED',
  'HIDDEN',
  'REMOVED',
  'DELETED',
] as const;
export type LostFoundStatus = (typeof LOST_FOUND_STATUSES)[number];

export const FILTER_FLAGS = ['PHONE_MASKED', 'EMAIL_MASKED', 'SOCIETY_WORD'] as const;
export type FilterFlag = (typeof FILTER_FLAGS)[number];

// ------------------------------------------------------------------ settings (7.11) and limits (BR-26-10, 19, 20, 26, 40, 47, 49)
export const SETTING = {
  tenantsCanPost: 'community.tenantsCanPost',
  familyCanPost: 'community.familyCanPost',
  postApprovalMode: 'community.postApprovalMode',
  listingApprovalMode: 'community.listingApprovalMode',
  residentEventsMode: 'community.residentEventsMode',
  groupCreateMode: 'community.groupCreateMode',
  autoHideReportUnits: 'community.autoHideReportUnits',
  blockedWords: 'community.blockedWords',
  maskPhoneNumbers: 'community.maskPhoneNumbers',
  postsPerHour: 'community.postsPerHour',
  commentsPerHour: 'community.commentsPerHour',
  listingsPerDay: 'community.listingsPerDay',
  reportsPerDay: 'community.reportsPerDay',
  listingExpiryDays: 'community.listingExpiryDays',
  lostFoundExpiryDays: 'community.lostFoundExpiryDays',
  eventReminderHours: 'community.eventReminderHours',
  eventGalleryDays: 'community.eventGalleryDays',
  eventChargeHeadKey: 'community.eventChargeHeadKey',
  showFlatLabel: 'community.showFlatLabel',
  showAttendeesToResidents: 'community.showAttendeesToResidents',
} as const;
export const POST_APPROVAL_MODES = ['OFF', 'FIRST_POSTS', 'ALL'] as const;
export type PostApprovalMode = (typeof POST_APPROVAL_MODES)[number];
export const LISTING_APPROVAL_MODES = ['OFF', 'ALL'] as const;
export type ListingApprovalMode = (typeof LISTING_APPROVAL_MODES)[number];
export const RESIDENT_EVENT_MODES = ['OFF', 'APPROVAL', 'OPEN'] as const;
export type ResidentEventsMode = (typeof RESIDENT_EVENT_MODES)[number];
export const GROUP_CREATE_MODES = ['ADMIN_ONLY', 'APPROVAL', 'OPEN'] as const;
export type GroupCreateMode = (typeof GROUP_CREATE_MODES)[number];

export const LIMITS = {
  postBodyMax: 2000,
  commentBodyMax: 1000,
  listingTitleMin: 3,
  listingTitleMax: 100,
  listingDescriptionMax: 2000,
  lostFoundTitleMax: 100,
  lostFoundDescriptionMax: 1000,
  postPhotosMax: 6,
  listingPhotosMax: 5,
  lostFoundPhotosMax: 3,
  galleryPhotosMax: 3,
  galleryPostsPerEvent: 200,
  galleryCaptionMax: 300,
  reportDetailsMax: 500,
  noteMin: 5,
  noteMax: 300,
  maxLinks: 3,
  duplicateWindowMinutes: 10,
  contactRequestsPerDay: 20,
  interestWindowHours: 24,
  firstPostsThreshold: 3,
  maxActiveBlocks: 200,
  maxPinned: 3,
  warningDays: 180,
  banMinHours: 1,
  banMaxDays: 365,
  editWindowHours: 24,
  maxGroups: 50,
  maxRenewals: 2,
  photoUrlMinutes: 5,
  blankLinesMax: 3,
} as const;

/** Rate-limit buckets of BR-26-19 (`community:rl:<societyId>:<userId>:<bucket>`). Reactions share the comment bucket (8.7). */
export const RATE_BUCKETS = {
  post: { setting: SETTING.postsPerHour, windowSeconds: 3600 },
  comment: { setting: SETTING.commentsPerHour, windowSeconds: 3600 },
  listing: { setting: SETTING.listingsPerDay, windowSeconds: 86_400 },
  report: { setting: SETTING.reportsPerDay, windowSeconds: 86_400 },
  contact: { fixed: LIMITS.contactRequestsPerDay, windowSeconds: 86_400 },
} as const;
export type RateBucket = keyof typeof RATE_BUCKETS;

// ------------------------------------------------------------------ errors (section 12; standard codes of module 00 section 6 too)
export const ERR = {
  noUnit: 'COMMUNITY_NO_UNIT',
  roleNotAllowed: 'COMMUNITY_ROLE_NOT_ALLOWED',
  postingRestricted: 'COMMUNITY_POSTING_RESTRICTED',
  userBlocked: 'COMMUNITY_USER_BLOCKED',
  selfModeration: 'COMMUNITY_SELF_MODERATION',
  cannotSanctionModerator: 'COMMUNITY_CANNOT_SANCTION_MODERATOR',
  groupNotMember: 'GROUP_NOT_MEMBER',
  eventRsvpRequired: 'EVENT_RSVP_REQUIRED',
  commentsLocked: 'COMMUNITY_COMMENTS_LOCKED',
  alreadyReported: 'COMMUNITY_ALREADY_REPORTED',
  sanctionActive: 'COMMUNITY_SANCTION_ACTIVE',
  eventFull: 'EVENT_FULL',
  rsvpDeadlinePassed: 'EVENT_RSVP_DEADLINE_PASSED',
  feeLocked: 'EVENT_FEE_LOCKED',
  galleryClosed: 'EVENT_GALLERY_CLOSED',
  renewLimit: 'LISTING_RENEW_LIMIT',
  listingNotActive: 'LISTING_NOT_ACTIVE',
  interestSent: 'LISTING_INTEREST_SENT',
  groupNameTaken: 'GROUP_NAME_TAKEN',
  groupLastAdmin: 'GROUP_LAST_ADMIN',
  groupAlreadyMember: 'GROUP_ALREADY_MEMBER',
  claimPending: 'LOSTFOUND_CLAIM_PENDING',
  contentBlocked: 'COMMUNITY_CONTENT_BLOCKED',
  replyDepth: 'COMMUNITY_REPLY_DEPTH',
  selfAction: 'COMMUNITY_SELF_ACTION',
  blockLimit: 'COMMUNITY_BLOCK_LIMIT',
  pinLimit: 'COMMUNITY_PIN_LIMIT',
  eventTimeInvalid: 'EVENT_TIME_INVALID',
  eventVenueInvalid: 'EVENT_VENUE_INVALID',
  capacityBelowConfirmed: 'EVENT_CAPACITY_BELOW_CONFIRMED',
  collectionInvalid: 'EVENT_COLLECTION_INVALID',
  chargeHeadMissing: 'EVENT_CHARGE_HEAD_MISSING',
  prohibitedItem: 'LISTING_PROHIBITED_ITEM',
  groupLimit: 'GROUP_LIMIT_REACHED',
  // standard codes used by this module
  notFound: 'NOT_FOUND',
  permissionDenied: 'PERMISSION_DENIED',
  invalidState: 'INVALID_STATE',
  staleVersion: 'STALE_VERSION',
  duplicate: 'DUPLICATE',
  rateLimited: 'RATE_LIMITED',
  fileNotLinkable: 'FILE_NOT_LINKABLE',
  noBillTo: 'NO_BILL_TO',
} as const;
export type CommunityErrorCode = (typeof ERR)[keyof typeof ERR];
/** HTTP status of every module-specific code (section 12); `community.errors.ts` builds the errors from it. */
export const ERR_STATUS: Record<string, number> = {
  COMMUNITY_NO_UNIT: 403,
  COMMUNITY_ROLE_NOT_ALLOWED: 403,
  COMMUNITY_POSTING_RESTRICTED: 403,
  COMMUNITY_USER_BLOCKED: 403,
  COMMUNITY_SELF_MODERATION: 403,
  COMMUNITY_CANNOT_SANCTION_MODERATOR: 403,
  GROUP_NOT_MEMBER: 403,
  EVENT_RSVP_REQUIRED: 403,
  COMMUNITY_COMMENTS_LOCKED: 409,
  COMMUNITY_ALREADY_REPORTED: 409,
  COMMUNITY_SANCTION_ACTIVE: 409,
  EVENT_FULL: 409,
  EVENT_RSVP_DEADLINE_PASSED: 409,
  EVENT_FEE_LOCKED: 409,
  EVENT_GALLERY_CLOSED: 409,
  LISTING_RENEW_LIMIT: 409,
  LISTING_NOT_ACTIVE: 409,
  LISTING_INTEREST_SENT: 409,
  GROUP_NAME_TAKEN: 409,
  GROUP_LAST_ADMIN: 409,
  GROUP_ALREADY_MEMBER: 409,
  LOSTFOUND_CLAIM_PENDING: 409,
  COMMUNITY_CONTENT_BLOCKED: 422,
  COMMUNITY_REPLY_DEPTH: 422,
  COMMUNITY_SELF_ACTION: 422,
  COMMUNITY_BLOCK_LIMIT: 422,
  COMMUNITY_PIN_LIMIT: 422,
  EVENT_TIME_INVALID: 422,
  EVENT_VENUE_INVALID: 422,
  EVENT_CAPACITY_BELOW_CONFIRMED: 422,
  EVENT_COLLECTION_INVALID: 422,
  EVENT_CHARGE_HEAD_MISSING: 422,
  LISTING_PROHIBITED_ITEM: 422,
  GROUP_LIMIT_REACHED: 422,
};

// ------------------------------------------------------------------ audit (9.3)
/** Audit entity types (`audit_logs.entityType`). */
export const ENTITY = {
  post: 'post',
  comment: 'post_comment',
  report: 'post_report',
  block: 'post_report',
  sanction: 'post_report',
  event: 'event',
  rsvp: 'event_rsvp',
  listing: 'marketplace_listing',
  group: 'group',
  groupMember: 'group_member',
  lostFound: 'lost_found_item',
} as const;
/** The `<type>` segment of the moderation audit actions (`community.<type>.hidden`, 9.3, 8.11). */
export const AUDIT_TYPE = {
  posts: 'post',
  comments: 'comment',
  listings: 'listing',
  'lost-found': 'lost_found',
  groups: 'group',
} as const;
export const auditAction = (type: string, verb: string): string => `community.${type}.${verb}`;

// ------------------------------------------------------------------ jobs (9.1)
export const COMMUNITY_QUEUE = 'community';
export const JOBS = {
  expireListings: 'community:expire-listings',
  eventComplete: 'community:event-complete',
  eventReminders: 'community:event-reminders',
  eventFanout: 'community:event-fanout',
  eventCancelRefunds: 'community:event-cancel-refunds',
  waitlistSweep: 'community:waitlist-sweep',
  lostFoundExpire: 'community:lostfound-expire',
  sanctionExpire: 'community:sanction-expire',
  counterRepair: 'community:counter-repair',
  retention: 'community:retention',
} as const;

// ------------------------------------------------------------------ files (BR-26-10, NEW module 01 purpose)
export const FILE_PURPOSE = { photo: 'COMMUNITY_PHOTO' } as const;
export const FILE_RULES = {
  COMMUNITY_PHOTO: {
    types: ['image/jpeg', 'image/png', 'image/webp'],
    maxBytes: 5 * 1024 * 1024,
    stripExifLocation: true,
  },
} as const;
/** `entityType` of `files.service.link` (8.1 footer). */
export const FILE_OWNER = {
  post: 'post',
  listing: 'listing',
  lostFound: 'lost_found',
  event: 'event',
} as const;
export type CommunityFileOwner = (typeof FILE_OWNER)[keyof typeof FILE_OWNER];

// ------------------------------------------------------------------ notifications (10)
export const NOTIFY_CATEGORY = 'COMMUNITY';
export const TEMPLATES = [
  'community.post_comment',
  'community.post_pending_review',
  'community.safety_alert_posted',
  'community.report_received',
  'community.content_auto_hidden',
  'community.content_hidden',
  'community.content_restored',
  'community.content_removed',
  'community.content_approved',
  'community.content_rejected',
  'community.warning_issued',
  'community.posting_banned',
  'community.posting_ban_lifted',
  'community.event_published',
  'community.event_proposal_pending',
  'community.event_proposal_decided',
  'community.event_updated',
  'community.event_cancelled',
  'community.event_reminder',
  'community.event_venue_problem',
  'community.rsvp_confirmed',
  'community.rsvp_waitlisted',
  'community.rsvp_promoted',
  'community.rsvp_removed',
  'community.listing_pending_review',
  'community.listing_expiring',
  'community.listing_expired',
  'community.listing_interest',
  'community.group_pending_review',
  'community.group_decided',
  'community.group_join_request',
  'community.group_join_decided',
  'community.group_removed',
  'community.group_archived',
  'community.lostfound_claim',
  'community.lostfound_claim_decided',
  'community.lostfound_closed',
] as const;
export type CommunityTemplateKey = (typeof TEMPLATES)[number];

/** Fixed texts (BR-26-18, 46, 58, 59). */
export const TEXT = {
  marketplaceDisclaimer:
    'Deals are between neighbours. The society and SocietyApp are not a party to any sale.',
  safetyAlertNote: 'For emergencies use SOS or the guard desk',
  formerResident: 'Former resident',
  hiddenResident: 'A resident',
  phoneHidden: '[number hidden]',
  emailHidden: '[email hidden]',
} as const;
