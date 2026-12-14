/** Module 25 constants (spec sections 2, 8, 9, 12). */

export const RESIDENT_QUEUE = 'resident';
export const JOBS = {
  buildExport: 'resident:build-personal-export',
  expireExports: 'resident:expire-exports',
} as const;

export const PERM = {
  home: 'resident.home.view',
  dues: 'resident.dues.view',
  paymentsView: 'resident.payments.view',
  paymentsCreate: 'resident.payments.create',
  householdView: 'resident.household.view',
  visitorsView: 'resident.visitors.view',
  visitorsCreate: 'resident.visitors.create',
  helpdeskView: 'resident.helpdesk.view',
  helpdeskCreate: 'resident.helpdesk.create',
  noticesView: 'resident.notices.view',
  amenitiesView: 'resident.amenities.view',
  amenitiesCreate: 'resident.amenities.create',
  pollsView: 'resident.polls.view',
  communityView: 'resident.community.view',
  documentsView: 'resident.documents.view',
  requestsView: 'resident.requests.view',
  financesView: 'resident.finances.view',
  approvalsInbox: 'approvals.inbox.view',
} as const;

export const ENT = {
  dashboardCard: 'reports.resident_dashboard_card',
  societySnapshot: 'reports.resident_society_snapshot',
  approvalsInbox: 'approvals.unified_inbox',
} as const;

export const AUDIT = {
  prefsUpdated: 'resident.preferences.updated',
  exportRequested: 'resident.data_export.requested',
  exportCompleted: 'resident.data_export.completed',
  exportFailed: 'resident.data_export.failed',
  exportDownloaded: 'resident.data_export.downloaded',
  exportPurged: 'resident.data_export.purged',
} as const;
export const ENTITY = 'resident_preferences';
export const EVENT_EXPORT = 'resident.export.updated';

export const ERR = {
  unitNotFound: 'UNIT_NOT_FOUND',
  localeNotAvailable: 'LOCALE_NOT_AVAILABLE',
  layoutInvalid: 'HOME_LAYOUT_INVALID',
  exportInProgress: 'EXPORT_IN_PROGRESS',
  exportNotReady: 'EXPORT_NOT_READY',
  exportNotFound: 'EXPORT_NOT_FOUND',
  staleVersion: 'STALE_VERSION',
  rateLimited: 'RATE_LIMITED',
  supportForbidden: 'SUPPORT_ROUTE_FORBIDDEN',
} as const;

export const UI_LOCALES = ['en-IN', 'hi-IN', 'mr-IN', 'gu-IN'] as const;
export const PLATFORM_LOCALES = [...UI_LOCALES, 'ta-IN', 'te-IN', 'kn-IN', 'bn-IN'] as const;

export const CARD_KEYS = [
  'header',
  'dues',
  'visitors',
  'snapshot',
  'issues',
  'notices',
  'actions',
  'upcoming',
  'dailyHelp',
  'tips',
  'committee',
] as const;
export type CardKey = (typeof CARD_KEYS)[number];

export const QUICK_ACTIONS = [
  'PAY',
  'INVITE_GUEST',
  'RAISE_COMPLAINT',
  'REPORT_BUILDING_ISSUE',
  'BOOK_AMENITY',
  'NOTICES',
  'DAILY_HELP',
  'GATE_PASS',
  'RECEIPTS',
  'STATEMENT',
  'POLLS',
  'DOCUMENTS',
  'PARKING',
  'HOUSEHOLD',
  'COMMITTEE',
  'SOCIETY_FINANCES',
] as const;
export type QuickAction = (typeof QUICK_ACTIONS)[number];
export const DEFAULT_QUICK_ACTIONS: QuickAction[] = [
  'PAY',
  'INVITE_GUEST',
  'RAISE_COMPLAINT',
  'REPORT_BUILDING_ISSUE',
  'BOOK_AMENITY',
  'NOTICES',
  'DAILY_HELP',
  'GATE_PASS',
];

export const TIP_KEYS = [
  'addFamily',
  'addVehicle',
  'installApp',
  'gateAlerts',
  'emergencyProfile',
  'completeProfile',
  'addPet',
  'tryAmenity',
  'setLanguage',
  'simpleMode',
] as const;
export type TipKey = (typeof TIP_KEYS)[number];
export const TIP_LINKS: Record<TipKey, string> = {
  addFamily: '/profile/home',
  addVehicle: '/profile/vehicles',
  installApp: '/profile/install',
  gateAlerts: '/profile/notifications',
  emergencyProfile: '/help/emergency-profile',
  completeProfile: '/profile/details',
  addPet: '/profile/pets',
  tryAmenity: '/community/amenities',
  setLanguage: '/profile/language',
  simpleMode: '/profile/appearance',
};

export const LAST_SEEN_KEYS = ['whatsNew', 'terms', 'privacy', 'tour', 'committee', 'financesIntro'] as const;

export const SEARCH_TYPES = ['INVOICE', 'NOTICE', 'TICKET', 'DOCUMENT', 'AMENITY'] as const;
export type SearchType = (typeof SEARCH_TYPES)[number];

export const LIMITS = {
  cardBudgetMs: 800,
  searchPerMinute: 30,
  maxDefaultUnits: 20,
  maxDismissedTips: 30,
  snoozeMaxDays: 90,
  exportCooldownHours: 24,
  exportValidDays: 7,
  exportAttempts: 3,
  exportStuckMinutes: 30,
  downloadUrlMinutes: 5,
  attentionSocieties: 10,
} as const;

export const EMERGENCY_NUMBERS = { national: '112', police: '100', fire: '101', ambulance: '102' } as const;
export const APP_LIMITS = { ticketPhotosMax: 5, ticketPhotoMaxMb: 25, visitorPassMaxEntries: 20 } as const;

/** Modules not built yet: their features and cards are always off (brief decision, spec 1). */
export const NOT_BUILT = { community: false, assistant: true } as const;

/**
 * `app-config.features` (spec 2 and 8.2): a feature is on when the caller holds ANY of `perms` and ANY of `ents` is on (read mode).
 * The keys are the ones of the owner module's own `/me/*` route (tests/modules/resident/resident.appconfig.test.ts cross-checks them
 * against the route registry). `false` = never on (module not built).
 */
export interface FeatureRule {
  perms: string[];
  ents: string[];
  flag?: string;
  setting?: string;
  off?: true;
}
const r = (perms: string[], ents: string[] = [], extra: Partial<FeatureRule> = {}): FeatureRule => ({
  perms,
  ents,
  ...extra,
});
export const FEATURES = {
  dues: r([PERM.dues]),
  payments: r([PERM.paymentsView]),
  autopay: r([PERM.paymentsView], ['payments.upi_autopay_mandates', 'payments.e_nach_mandates'], {
    flag: 'payments.upi_autopay',
  }),
  collections: r([PERM.dues, PERM.financesView], ['billing.festival_and_event_collections']),
  receipts: r([PERM.paymentsView], ['payments.receipts']),
  advance: r([PERM.paymentsView], ['payments.unit_wallet']),
  declaredTransfer: r([PERM.paymentsCreate], ['payments.resident_declared_transfers']),
  statement: r([PERM.dues], ['billing.statement_of_account']),
  deposits: r([PERM.dues], ['accounting.deposits_ledger']),
  waterUsage: r([PERM.dues], ['assets.resident_consumption_view']),
  visitors: r(
    [PERM.visitorsView],
    ['visitor.walk_in_with_resident_approval', 'visitor.pre_approved_invites'],
  ),
  walkInApproval: r([PERM.visitorsView], ['visitor.walk_in_with_resident_approval']),
  passes: r([PERM.visitorsView], ['visitor.pre_approved_invites']),
  recurringPasses: r([PERM.visitorsView], ['visitor.frequent_recurring_passes']),
  deliveries: r([PERM.visitorsView], ['visitor.leave_at_gate_parcel_room']),
  domesticHelp: r([PERM.householdView], ['staff.multi_flat_help_linking']),
  guestParking: r([PERM.visitorsView], ['parking.guest_parking_pre_booking']),
  helpdesk: r([PERM.helpdeskView], ['helpdesk.raise_ticket']),
  buildingIssues: r([PERM.helpdeskView], ['helpdesk.affected_residents_updates']),
  publicIssueBoard: r([PERM.helpdeskView], ['helpdesk.public_community_issue_board']),
  qrTicketing: r([PERM.helpdeskCreate], ['helpdesk.qr_code_ticketing']),
  // module 26: entitlement-driven (the routes also accept `community.posts.view`; the resident app keys on the resident permission)
  communityFeed: r([PERM.communityView], ['community.community_feed']),
  events: r([PERM.communityView], ['community.events_with_rsvp']),
  marketplace: r([PERM.communityView], ['community.marketplace_and_classifieds']),
  groups: r([PERM.communityView], ['community.interest_groups_and_clubs']),
  lostFound: r([PERM.communityView], ['community.lost_and_found']),
  polls: r([PERM.pollsView], ['governance.polls_engine']),
  elections: r([PERM.pollsView], ['governance.society_elections']),
  meetings: r([PERM.pollsView], ['governance.meeting_scheduler']),
  surveys: r([PERM.noticesView], ['communication.surveys_with_analytics']),
  notices: r([PERM.noticesView]),
  amenities: r([PERM.amenitiesView], ['amenities.amenity_catalogue']),
  documents: r([PERM.documentsView], ['documents.folder_repository']),
  certificates: r([PERM.documentsView], ['documents.certificate_desk']),
  ruleBook: r([PERM.documentsView], ['documents.rule_book_and_fines']),
  directory: r([PERM.communityView], ['residents.resident_directory']),
  committee: r([PERM.home], ['governance.committee_terms'], { setting: 'committee.showOnResidentApp' }),
  finances: r([PERM.financesView], [], { setting: 'finance.showFinancesToResidents' }),
  household: r([PERM.householdView], ['residents.person_registry']),
  familyMembers: r([PERM.householdView], ['residents.family_members']),
  pets: r([PERM.home], ['residents.pets_registry']),
  emergencyProfile: r([PERM.home], ['residents.emergency_profile']),
  tenancies: r([PERM.householdView], ['residents.tenancies']),
  moveRequests: r([PERM.requestsView], ['residents.move_in_workflow', 'residents.move_out_workflow']),
  renovationPermits: r([PERM.requestsView], ['residents.renovation_permits']),
  ownershipTransfer: r([PERM.requestsView], ['residents.ownership_transfer']),
  vehicles: r([PERM.householdView], ['parking.vehicle_registry']),
  parkingWaitlist: r([PERM.householdView], ['parking.waitlist_fair_lottery']),
  approvalRequests: r([PERM.requestsView, PERM.amenitiesView], ['approvals.unified_inbox']),
  sos: r([PERM.home]),
  assistant: r([PERM.home], [], { off: true }),
} satisfies Record<string, FeatureRule>;
export type FeatureKey = keyof typeof FEATURES;
export type Features = Partial<Record<FeatureKey, boolean>>;

/** Quick action → the feature(s) it needs (any). */
export const QUICK_ACTION_FEATURE: Record<QuickAction, FeatureKey[]> = {
  PAY: ['payments', 'dues'],
  INVITE_GUEST: ['passes'],
  RAISE_COMPLAINT: ['helpdesk'],
  REPORT_BUILDING_ISSUE: ['buildingIssues'],
  BOOK_AMENITY: ['amenities'],
  NOTICES: ['notices'],
  DAILY_HELP: ['domesticHelp'],
  GATE_PASS: ['passes'],
  RECEIPTS: ['receipts'],
  STATEMENT: ['statement'],
  POLLS: ['polls'],
  DOCUMENTS: ['documents'],
  PARKING: ['vehicles'],
  HOUSEHOLD: ['household'],
  COMMITTEE: ['committee'],
  SOCIETY_FINANCES: ['finances'],
};

/** Features that make the Community tab visible (8.2). */
export const COMMUNITY_FEATURES: FeatureKey[] = [
  'notices',
  'surveys',
  'events',
  'communityFeed',
  'marketplace',
  'groups',
  'lostFound',
  'polls',
  'elections',
  'meetings',
  'amenities',
  'documents',
  'directory',
  'committee',
  'finances',
];
export const VISITOR_TAB_FEATURES: FeatureKey[] = [
  'walkInApproval',
  'passes',
  'deliveries',
  'domesticHelp',
  'guestParking',
];
