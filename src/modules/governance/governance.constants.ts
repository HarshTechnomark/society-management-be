/**
 * Module 22 (meetings, polls and elections) names: permissions, entitlements, settings, enums, limits, jobs, audit actions, realtime events,
 * notification keys and error codes. Parts may APPEND in their own marked block; never rename a name here.
 */

export const GOVERNANCE_QUEUE = 'governance';
/** Two-digit module number (`registerTemplates`). */
export const MODULE_NO = '22';

// ------------------------------------------------------------------ permissions (2.1; all exist in ROLES_AND_PERMISSIONS.md)
export const PERM = {
  meetingsView: 'governance.meetings.view',
  meetingsCreate: 'governance.meetings.create',
  meetingsEdit: 'governance.meetings.edit',
  meetingsApprove: 'governance.meetings.approve',
  pollsView: 'governance.polls.view',
  pollsCreate: 'governance.polls.create',
  pollsEdit: 'governance.polls.edit',
  pollsApprove: 'governance.polls.approve',
  electionsView: 'governance.elections.view',
  electionsCreate: 'governance.elections.create',
  electionsEdit: 'governance.elections.edit',
  electionsApprove: 'governance.elections.approve',
  residentView: 'resident.polls.view',
  residentCreate: 'resident.polls.create',
} as const;

// ------------------------------------------------------------------ entitlements (2.2; module 04 catalogue, all PREMIUM)
export const ENT = {
  meetingScheduler: 'governance.meeting_scheduler',
  noticePeriodEngine: 'governance.notice_period_engine',
  agendaBuilder: 'governance.agenda_builder',
  qrAttendance: 'governance.qr_and_online_attendance',
  liveQuorum: 'governance.live_quorum_meter',
  minutes: 'governance.minutes_drafting',
  actionItems: 'governance.action_items_tracker',
  resolutions: 'governance.resolutions_register',
  polls: 'governance.polls_engine',
  eligibilityRules: 'governance.eligibility_rules',
  sealedFormal: 'governance.sealed_formal_voting',
  elections: 'governance.society_elections',
  proxyVoting: 'governance.proxy_voting',
  agmEVoting: 'governance.agm_e_voting_per_flat',
  timeline: 'governance.governance_timeline',
} as const;
export type GovernanceEntitlement = (typeof ENT)[keyof typeof ENT];

// ------------------------------------------------------------------ settings (7.11, module 08 namespace `governance`)
export const SETTING = {
  noticeDaysAgm: 'governance.noticeDaysAgm',
  noticeDaysSgm: 'governance.noticeDaysSgm',
  noticeDaysCommittee: 'governance.noticeDaysCommittee',
  noticeDaysSubCommittee: 'governance.noticeDaysSubCommittee',
  noticeDaysAdjourned: 'governance.noticeDaysAdjourned',
  shortNoticeCommittee: 'governance.shortNoticeCommittee',
  agmDueMonths: 'governance.agmDueMonths',
  tenantsMayVote: 'governance.tenantsMayVote',
  defaultVoteBasis: 'governance.defaultVoteBasis',
  quorumRules: 'governance.quorumRules',
  quorumWaitMinutes: 'governance.quorumWaitMinutes',
  adjournedQuorum: 'governance.adjournedQuorum',
  specialMajority: 'governance.specialMajority',
  chairCastingVote: 'governance.chairCastingVote',
  proxyMeetings: 'governance.proxyMeetings',
  proxyElections: 'governance.proxyElections',
  proxyDeadlineHours: 'governance.proxyDeadlineHours',
  proxyMaxPerHolder: 'governance.proxyMaxPerHolder',
  proxyCountsForQuorum: 'governance.proxyCountsForQuorum',
  qrTokenSeconds: 'governance.qrTokenSeconds',
  meetingReminderHours: 'governance.meetingReminderHours',
  minutesApprovalDays: 'governance.minutesApprovalDays',
  minutesVisibleToMembers: 'governance.minutesVisibleToMembers',
  actionReminderDays: 'governance.actionReminderDays',
  actionEscalationDays: 'governance.actionEscalationDays',
  anonymousMinBallots: 'governance.anonymousMinBallots',
  formalVoteReauth: 'governance.formalVoteReauth',
  maxDuesPaise: 'governance.maxDuesPaise',
  electionMinStageHours: 'governance.electionMinStageHours',
} as const;
/** Module 08 keys this module reads (committee strength, BR-22-56 / BR-22-59). */
export const COMMITTEE_SETTING = {
  minStrength: 'committee.minStrength',
  maxStrength: 'committee.maxStrength',
  ownersOnly: 'committee.ownersOnly',
  maxTermYears: 'committee.maxTermYears',
} as const;

// ------------------------------------------------------------------ enums (section 7)
export const MEETING_TYPES = ['COMMITTEE', 'SUB_COMMITTEE', 'AGM', 'SGM'] as const;
export type MeetingType = (typeof MEETING_TYPES)[number];
export const GENERAL_MEETING_TYPES: readonly MeetingType[] = ['AGM', 'SGM'];
export const MEETING_MODES = ['IN_PERSON', 'ONLINE', 'HYBRID'] as const;
export type MeetingMode = (typeof MEETING_MODES)[number];
export const MEETING_STATUSES = [
  'DRAFT',
  'PUBLISHED',
  'IN_PROGRESS',
  'CLOSED',
  'ADJOURNED',
  'CANCELLED',
] as const;
export type MeetingStatus = (typeof MEETING_STATUSES)[number];
export const INVITEE_SCOPES = ['COMMITTEE', 'ALL_MEMBERS', 'CUSTOM'] as const;
export type InviteeScope = (typeof INVITEE_SCOPES)[number];
export const COUNT_BASES = ['MEMBER', 'UNIT'] as const;
export type CountBasis = (typeof COUNT_BASES)[number];
export const AGENDA_TEMPLATES = ['NONE', 'AGM_STANDARD'] as const;
export const MINUTES_STATUSES = ['NOT_STARTED', 'DRAFT', 'IN_APPROVAL', 'APPROVED'] as const;
export type MinutesStatus = (typeof MINUTES_STATUSES)[number];
export const ATTENDEE_CAPACITIES = [
  'COMMITTEE',
  'OWNER',
  'CO_OWNER',
  'TENANT',
  'INVITEE',
  'AUDITOR',
] as const;
export type AttendeeCapacity = (typeof ATTENDEE_CAPACITIES)[number];
export const RSVPS = ['PENDING', 'YES', 'NO', 'MAYBE'] as const;
export type Rsvp = (typeof RSVPS)[number];
export const ATTENDANCE_MARKS = ['NOT_MARKED', 'PRESENT', 'ABSENT', 'APOLOGY'] as const;
export type AttendanceMark = (typeof ATTENDANCE_MARKS)[number];
export const ATTENDANCE_MODES = ['IN_PERSON', 'ONLINE', 'PROXY'] as const;
export type AttendanceMode = (typeof ATTENDANCE_MODES)[number];
/** 7.2 plus 'PROXY' (BR-22-21 sets it; README deviation D4). */
export const ATTENDANCE_SOURCES = ['MANUAL', 'QR', 'ONLINE_JOIN', 'PROXY'] as const;
export type AttendanceSource = (typeof ATTENDANCE_SOURCES)[number];
export const PROXY_STATUSES = ['NONE', 'PENDING_VERIFICATION', 'VERIFIED', 'REJECTED', 'VOID'] as const;
export type ProxyStatus = (typeof PROXY_STATUSES)[number];
export const AGENDA_ITEM_KINDS = ['AGENDA', 'ACTION'] as const;
export type AgendaItemKind = (typeof AGENDA_ITEM_KINDS)[number];
export const AGENDA_OUTCOMES = ['PENDING', 'DISCUSSED', 'RESOLVED', 'DEFERRED', 'NOT_TAKEN'] as const;
export type AgendaOutcome = (typeof AGENDA_OUTCOMES)[number];
export const RESOLUTION_KINDS = ['ORDINARY', 'SPECIAL'] as const;
export type ResolutionKind = (typeof RESOLUTION_KINDS)[number];
export const ACTION_STATUSES = ['OPEN', 'IN_PROGRESS', 'DONE', 'CANCELLED'] as const;
export type ActionStatus = (typeof ACTION_STATUSES)[number];
export const RESOLUTION_STATUSES = ['PASSED', 'FAILED', 'WITHDRAWN'] as const;
export type ResolutionStatus = (typeof RESOLUTION_STATUSES)[number];
export const LINKED_ENTITY_TYPES = [
  'EXPENSE',
  'PURCHASE_ORDER',
  'COLLECTION',
  'APPROVAL_REQUEST',
  'BILLING_RULE',
  'OTHER',
] as const;
export type LinkedEntityType = (typeof LINKED_ENTITY_TYPES)[number];
export const POLL_KINDS = ['INFORMAL', 'FORMAL'] as const;
export type PollKind = (typeof POLL_KINDS)[number];
export const CHOICE_TYPES = ['SINGLE', 'MULTIPLE'] as const;
export type ChoiceType = (typeof CHOICE_TYPES)[number];
export const POLL_AUDIENCES = ['OWNERS', 'RESIDENTS', 'COMMITTEE'] as const;
export type PollAudience = (typeof POLL_AUDIENCES)[number];
export const RESULT_VISIBILITIES = ['LIVE', 'AFTER_CLOSE', 'ADMIN_ONLY'] as const;
export type ResultVisibility = (typeof RESULT_VISIBILITIES)[number];
export const PASS_RULES = ['NONE', 'SIMPLE_MAJORITY', 'TWO_THIRDS', 'THREE_QUARTERS'] as const;
export type PassRule = (typeof PASS_RULES)[number];
export const POLL_STATUSES = ['DRAFT', 'SCHEDULED', 'OPEN', 'CLOSED', 'CLOSED_INVALID', 'CANCELLED'] as const;
export type PollStatus = (typeof POLL_STATUSES)[number];
export const POLL_OUTCOMES = ['PASSED', 'FAILED', 'NO_RULE'] as const;
export type PollOutcome = (typeof POLL_OUTCOMES)[number];
export const INTEGRITY_STATUSES = ['UNCHECKED', 'OK', 'MISMATCH'] as const;
export type IntegrityStatus = (typeof INTEGRITY_STATUSES)[number];
export const ELIGIBLE_AS = ['OWNER', 'TENANT', 'COMMITTEE'] as const;
export type EligibleAs = (typeof ELIGIBLE_AS)[number];
export const ROLL_STATES = ['ELIGIBLE', 'INELIGIBLE', 'VOTED', 'REMOVED'] as const;
export type RollState = (typeof ROLL_STATES)[number];
export const INELIGIBLE_REASONS = ['DUES', 'NO_LOGIN', 'OWNERSHIP_ENDED'] as const;
export type IneligibleReason = (typeof INELIGIBLE_REASONS)[number];
export const ELECTION_INELIGIBLE_REASONS = [...INELIGIBLE_REASONS, 'OFFICER_REMOVED'] as const;
export type ElectionIneligibleReason = (typeof ELECTION_INELIGIBLE_REASONS)[number];
export const CAST_CHANNELS = ['SELF', 'PROXY'] as const;
export type CastChannel = (typeof CAST_CHANNELS)[number];
export const ELECTION_STATUSES = [
  'DRAFT',
  'ANNOUNCED',
  'NOMINATIONS_OPEN',
  'SCRUTINY',
  'WITHDRAWAL',
  'POLLING',
  'COUNTING',
  'RESULTS_DECLARED',
  'CANCELLED',
] as const;
export type ElectionStatus = (typeof ELECTION_STATUSES)[number];
export const FINISHED_ELECTION_STATUSES: readonly ElectionStatus[] = ['RESULTS_DECLARED', 'CANCELLED'];
export const CANDIDATE_STATUSES = [
  'SUBMITTED',
  'ACCEPTED',
  'REJECTED',
  'WITHDRAWN',
  'ELECTED',
  'NOT_ELECTED',
] as const;
export type CandidateStatus = (typeof CANDIDATE_STATUSES)[number];
export const CONSENTS = ['PENDING', 'CONSENTED', 'DECLINED'] as const;
export type Consent = (typeof CONSENTS)[number];
/** BR-22-59 reason codes of a failed candidate eligibility check. */
export const CANDIDATE_INELIGIBLE_REASONS = [
  'NOT_OWNER',
  'DUES',
  'MIN_TENURE',
  'FLAT_ALREADY_REPRESENTED',
  'NOT_RESIDING',
  'NO_LOGIN',
  'IS_RETURNING_OFFICER',
] as const;
export type CandidateIneligibleReason = (typeof CANDIDATE_INELIGIBLE_REASONS)[number];
export const QUORUM_RULE_KINDS = ['MAJORITY', 'FRACTION', 'FIXED', 'LOWER_OF', 'HIGHER_OF'] as const;
export type QuorumRuleKind = (typeof QUORUM_RULE_KINDS)[number];
export interface QuorumRule {
  rule: QuorumRuleKind;
  fractionBp?: number;
  fixed?: number;
}
export type SpecialMajority = 'TWO_THIRDS' | 'THREE_QUARTERS';
export interface SeatCategory {
  key: string;
  label: string;
  seats: number;
}
export interface VoterRules {
  audience: 'OWNERS' | 'RESIDENTS';
  voteBasis: CountBasis;
  duesCleared: boolean;
  maxDuesPaise: number;
}
export interface CandidateRules {
  ownersOnly: boolean;
  duesCleared: boolean;
  maxDuesPaise: number;
  minOwnershipMonths: number;
  onePerFlat: boolean;
  residingOnly: boolean;
}

// ------------------------------------------------------------------ limits (sections 5 and 8)
export const LIMITS = {
  titleMin: 3,
  titleMax: 200,
  descriptionMax: 2000,
  venueMin: 3,
  venueMax: 200,
  linkMax: 500,
  reasonMin: 10,
  reasonMax: 300,
  agendaItemsMax: 60,
  agendaTitleMax: 250,
  agendaDescriptionMax: 5000,
  draftResolutionMax: 2000,
  attachmentsMax: 5,
  durationMax: 600,
  inviteesMax: 100,
  attendanceMarksMax: 300,
  resolutionTextMin: 10,
  resolutionTextMax: 4000,
  amountMaxPaise: 10_000_000_000_000,
  minutesMax: 100_000,
  erratumMax: 1000,
  errataMax: 50,
  actionDueMaxDays: 730,
  completionNoteMax: 500,
  pollOptionsMin: 2,
  pollOptionsMax: 20,
  optionLabelMax: 200,
  buildingIdsMax: 50,
  pollMinWindowMs: 60 * 60 * 1000,
  pollMaxWindowDays: 60,
  maxDuesPaise: 10_000_000,
  seatCategoriesMax: 6,
  seatsMin: 3,
  seatsMax: 25,
  categoryLabelMin: 2,
  categoryLabelMax: 60,
  pollingWindowMinHours: 6,
  minOwnershipMonthsMax: 240,
  manifestoMax: 2000,
  scrutinyReasonMax: 500,
  witnessMin: 3,
  witnessMax: 120,
  startEarlyMinutes: 30,
  listLimitMax: 100,
  ballotsPerMinute: 10,
  checkInsPerMinute: 20,
  homeBlockMax: 5,
  homeResolutionTextMax: 140,
  integrityLookbackDays: 400,
} as const;
/** BR-22-24: the standard AGM agenda (the society verifies it against its bye-laws). */
export const AGM_STANDARD_AGENDA: readonly {
  title: string;
  requiresResolution: boolean;
  resolutionKind?: ResolutionKind;
}[] = [
  { title: 'Confirm the minutes of the previous general meeting', requiresResolution: false },
  {
    title: 'Adopt the audited statement of accounts and the audit report for the year',
    requiresResolution: true,
    resolutionKind: 'ORDINARY',
  },
  {
    title: 'Approve the budget and maintenance charges for the coming year',
    requiresResolution: true,
    resolutionKind: 'ORDINARY',
  },
  {
    title: 'Appoint the statutory auditor and fix the remuneration',
    requiresResolution: true,
    resolutionKind: 'ORDINARY',
  },
  { title: 'Report of the managing committee', requiresResolution: false },
  { title: 'Election of the managing committee, if its term is ending', requiresResolution: false },
  { title: 'Any other matter with the permission of the chair', requiresResolution: false },
];

// ------------------------------------------------------------------ module 01 additions (7.11)
export const FILE_PURPOSE = { document: 'GOVERNANCE_DOCUMENT' } as const;
export const FILE_RULES = {
  GOVERNANCE_DOCUMENT: {
    types: ['application/pdf', 'image/jpeg', 'image/png'],
    maxBytes: 10 * 1024 * 1024,
  },
} as const;
export type GovernanceFilePurpose = (typeof FILE_PURPOSE)[keyof typeof FILE_PURPOSE];
/** Number series (already in `number_sequences` CHECK and `SERIES_PREFIX`: MTG, RES). */
export const SERIES = { meeting: 'MEETING', resolution: 'RESOLUTION' } as const;
/** Module 14 approval type (already in the module 14 catalogue, owner module 22). */
export const APPROVAL_TYPE = { minutes: 'MINUTES' } as const;
/** Audit / file-link entity types. */
export const ENTITY = {
  meeting: 'meeting',
  attendee: 'meeting_attendee',
  agendaItem: 'agenda_item',
  actionItem: 'action_item',
  resolution: 'resolution',
  poll: 'poll',
  pollVote: 'poll_vote',
  election: 'election',
  electionVote: 'election_vote',
  candidate: 'election_candidate',
} as const;
/** Module 16 system notice (BR-22-6). */
export const NOTICE = {
  sourceModule: '22',
  category: 'GOVERNANCE',
  meetingRef: 'meeting',
  electionRef: 'election',
} as const;

// ------------------------------------------------------------------ jobs (9.1, queue `governance`)
export const JOBS = {
  openPolls: 'open-polls',
  closePolls: 'close-polls',
  advanceElections: 'advance-elections',
  pollClosingReminder: 'poll-closing-reminder',
  meetingReminders: 'meeting-reminders',
  agmDue: 'agm-due',
  actionReminders: 'action-reminders',
  minutesReminders: 'minutes-reminders',
  renderNotice: 'render-notice',
  renderMinutes: 'render-minutes',
  renderElectionReport: 'render-election-report',
  integrityCheck: 'governance-integrity-check',
} as const;
export type GovernanceJob = (typeof JOBS)[keyof typeof JOBS];
/**
 * BR-22-84 / 9.1: the jobs that keep a vote window moving run with module 05 tag `governance` (ACTIVE, PAST_DUE, SUSPENDED) and with NO
 * entitlement check (a downgrade makes the module read-only, never leaves a vote hanging). Every other job uses tag `normal` + `JOB_FEATURE`.
 */
export const VOTE_WINDOW_JOBS: readonly GovernanceJob[] = [
  JOBS.openPolls,
  JOBS.closePolls,
  JOBS.advanceElections,
];
export const JOB_FEATURE: Record<GovernanceJob, GovernanceEntitlement | null> = {
  'open-polls': null,
  'close-polls': null,
  'advance-elections': null,
  'poll-closing-reminder': ENT.polls,
  'meeting-reminders': ENT.meetingScheduler,
  'agm-due': ENT.meetingScheduler,
  'action-reminders': ENT.actionItems,
  'minutes-reminders': ENT.minutes,
  'render-notice': null,
  'render-minutes': null,
  'render-election-report': null,
  'governance-integrity-check': null,
};
export const JOB_SCHEDULE = {
  'open-polls': { everyMs: 60_000 },
  'close-polls': { everyMs: 60_000 },
  'advance-elections': { everyMs: 60_000 },
  'poll-closing-reminder': { everyMs: 15 * 60_000 },
  'meeting-reminders': { everyMs: 15 * 60_000 },
  'agm-due': { dailyAtIst: '08:30' },
  'action-reminders': { dailyAtIst: '09:00' },
  'minutes-reminders': { dailyAtIst: '09:10' },
  'governance-integrity-check': { dailyAtIst: '02:10' },
} as const;
/** jobId builders of the on-demand jobs (9.1 idempotency). */
export const JOB_ID = {
  notice: (meetingId: number, revision: number) => `notice:${meetingId}:${revision}`,
  minutes: (meetingId: number, errata: number) => `minutes:${meetingId}:${errata}`,
  electionReport: (electionId: number) => `erreport:${electionId}`,
} as const;

// ------------------------------------------------------------------ audit actions (9.3)
export const AUDIT = {
  meetingCreated: 'governance.meeting.created',
  meetingUpdated: 'governance.meeting.updated',
  meetingPublished: 'governance.meeting.published',
  meetingRescheduled: 'governance.meeting.rescheduled',
  meetingCorrigendum: 'governance.meeting.corrigendum_issued',
  meetingCancelled: 'governance.meeting.cancelled',
  meetingStarted: 'governance.meeting.started',
  meetingAdjourned: 'governance.meeting.adjourned',
  meetingClosed: 'governance.meeting.closed',
  meetingDeleted: 'governance.meeting.deleted',
  attendanceMarked: 'governance.attendance.marked',
  attendanceCheckedIn: 'governance.attendance.checked_in',
  rsvpSet: 'governance.rsvp.set',
  proxySubmitted: 'governance.proxy.submitted',
  proxyVerified: 'governance.proxy.verified',
  proxyRejected: 'governance.proxy.rejected',
  proxyVoided: 'governance.proxy.voided',
  agendaCreated: 'governance.agenda_item.created',
  agendaUpdated: 'governance.agenda_item.updated',
  agendaDeleted: 'governance.agenda_item.deleted',
  agendaReordered: 'governance.agenda_item.reordered',
  resolutionRecorded: 'governance.resolution.recorded',
  resolutionUpdated: 'governance.resolution.updated',
  resolutionWithdrawn: 'governance.resolution.withdrawn',
  resolutionLinked: 'governance.resolution.linked',
  resolutionLocked: 'governance.resolution.locked',
  minutesDrafted: 'governance.minutes.drafted',
  minutesSaved: 'governance.minutes.saved',
  minutesSubmitted: 'governance.minutes.submitted',
  minutesApproved: 'governance.minutes.approved',
  minutesReturned: 'governance.minutes.returned',
  minutesErratum: 'governance.minutes.erratum_added',
  minutesPublished: 'governance.minutes.published',
  actionCreated: 'governance.action_item.created',
  actionUpdated: 'governance.action_item.updated',
  actionCompleted: 'governance.action_item.completed',
  actionCancelled: 'governance.action_item.cancelled',
  actionReopened: 'governance.action_item.reopened',
  actionEscalated: 'governance.action_item.escalated',
  pollCreated: 'governance.poll.created',
  pollUpdated: 'governance.poll.updated',
  pollPublished: 'governance.poll.published',
  pollOpened: 'governance.poll.opened',
  pollClosed: 'governance.poll.closed',
  pollCancelled: 'governance.poll.cancelled',
  pollResultsPublished: 'governance.poll.results_published',
  pollExported: 'governance.poll.exported',
  pollVoteCast: 'governance.poll.vote_cast',
  pollVoteChanged: 'governance.poll.vote_changed',
  /** Added by 22.3: a DRAFT poll deleted (meetings have `meeting.deleted`; 9.3 lists none for polls). */
  pollDeleted: 'governance.poll.deleted',
  electionCreated: 'governance.election.created',
  electionUpdated: 'governance.election.updated',
  electionAnnounced: 'governance.election.announced',
  electionRollRefreshed: 'governance.election.roll_refreshed',
  electionRollEdited: 'governance.election.roll_edited',
  nominationFiled: 'governance.election.nomination_filed',
  nominationConsent: 'governance.election.nomination_consent',
  nominationScrutinised: 'governance.election.nomination_scrutinised',
  nominationWithdrawn: 'governance.election.nomination_withdrawn',
  electionPollingOpened: 'governance.election.polling_opened',
  electionCounted: 'governance.election.counted',
  electionTieBroken: 'governance.election.tie_broken',
  electionDeclared: 'governance.election.declared',
  electionCancelled: 'governance.election.cancelled',
  electionBallotCast: 'governance.election.ballot_cast',
  integrityMismatch: 'governance.integrity.mismatch_found',
} as const;

// ------------------------------------------------------------------ realtime (9.4; payloads carry ids, states and counts only)
export const ROOM = {
  meeting: (id: number) => `meeting:${id}`,
  poll: (id: number) => `poll:${id}`,
  election: (id: number) => `election:${id}`,
  user: (id: number) => `user:${id}`,
} as const;
export const RT = {
  quorumChanged: 'governance.quorum.changed',
  meetingChanged: 'governance.meeting.changed',
  pollTurnout: 'governance.poll.turnout',
  pollChanged: 'governance.poll.changed',
  electionChanged: 'governance.election.changed',
  electionTurnout: 'governance.election.turnout',
  consentRequested: 'governance.nomination.consent_requested',
} as const;

// ------------------------------------------------------------------ notifications (section 10)
export const NOTIFY = {
  meetingNotice: 'governance.meeting_notice',
  meetingCorrigendum: 'governance.meeting_corrigendum',
  meetingRescheduled: 'governance.meeting_rescheduled',
  meetingCancelled: 'governance.meeting_cancelled',
  meetingReminder: 'governance.meeting_reminder',
  agmDue: 'governance.agm_due',
  proxyDecision: 'governance.proxy_decision',
  minutesReminder: 'governance.minutes_reminder',
  minutesApproved: 'governance.minutes_approved',
  minutesReturned: 'governance.minutes_returned',
  actionItemAssigned: 'governance.action_item_assigned',
  actionItemDue: 'governance.action_item_due',
  actionItemOverdue: 'governance.action_item_overdue',
  actionItemEscalated: 'governance.action_item_escalated',
  pollPublished: 'governance.poll_published',
  pollClosingSoon: 'governance.poll_closing_soon',
  pollResults: 'governance.poll_results',
  electionAnnounced: 'governance.election_announced',
  nominationConsentRequest: 'governance.nomination_consent_request',
  nominationDecision: 'governance.nomination_decision',
  pollingOpen: 'governance.polling_open',
  pollingClosingSoon: 'governance.polling_closing_soon',
  electionResults: 'governance.election_results',
  integrityAlert: 'governance.integrity_alert',
} as const;
export type GovernanceTemplateKey = (typeof NOTIFY)[keyof typeof NOTIFY];

// ------------------------------------------------------------------ errors (section 12; the section 12 names win where the spec differs)
export const ERR = {
  notImplemented: 'NOT_IMPLEMENTED',
  validation: 'VALIDATION_FAILED',
  staleVersion: 'STALE_VERSION',
  invalidState: 'INVALID_STATE',
  notFound: 'NOT_FOUND',
  reauthRequired: 'REAUTH_REQUIRED',
  pollNotEligible: 'POLL_NOT_ELIGIBLE',
  pollResultsHidden: 'POLL_RESULTS_HIDDEN',
  electionNotEligible: 'ELECTION_NOT_ELIGIBLE',
  notReturningOfficer: 'NOT_RETURNING_OFFICER',
  nominationNotSponsor: 'NOMINATION_NOT_SPONSOR',
  meetingNotFound: 'MEETING_NOT_FOUND',
  resolutionNotFound: 'RESOLUTION_NOT_FOUND',
  pollNotFound: 'POLL_NOT_FOUND',
  electionNotFound: 'ELECTION_NOT_FOUND',
  candidateNotFound: 'CANDIDATE_NOT_FOUND',
  agendaItemNotFound: 'AGENDA_ITEM_NOT_FOUND',
  actionItemNotFound: 'ACTION_ITEM_NOT_FOUND',
  attendeeNotFound: 'ATTENDEE_NOT_FOUND',
  rollEntryNotFound: 'ROLL_ENTRY_NOT_FOUND',
  minutesLocked: 'MINUTES_LOCKED',
  resolutionLocked: 'RESOLUTION_LOCKED',
  actionItemClosed: 'ACTION_ITEM_CLOSED',
  pollAlreadyVoted: 'POLL_ALREADY_VOTED',
  pollVoteChangeNotAllowed: 'POLL_VOTE_CHANGE_NOT_ALLOWED',
  pollNotOpen: 'POLL_NOT_OPEN',
  pollAlreadyAttached: 'POLL_ALREADY_ATTACHED',
  electionAlreadyActive: 'ELECTION_ALREADY_ACTIVE',
  electionAlreadyVoted: 'ELECTION_ALREADY_VOTED',
  electionNotPolling: 'ELECTION_NOT_POLLING',
  electionRollLocked: 'ELECTION_ROLL_LOCKED',
  electionScrutinyPending: 'ELECTION_SCRUTINY_PENDING',
  electionCountNotReady: 'ELECTION_COUNT_NOT_READY',
  electionTiePending: 'ELECTION_TIE_PENDING',
  nominationConsentPending: 'NOMINATION_CONSENT_PENDING',
  nominationDuplicate: 'NOMINATION_DUPLICATE',
  proxyAlreadyExists: 'PROXY_ALREADY_EXISTS',
  proxyNotPending: 'PROXY_NOT_PENDING',
  noticePeriodTooShort: 'NOTICE_PERIOD_TOO_SHORT',
  shortNoticeNotAllowed: 'SHORT_NOTICE_NOT_ALLOWED',
  meetingAgendaEmpty: 'MEETING_AGENDA_EMPTY',
  meetingVenueRequired: 'MEETING_VENUE_REQUIRED',
  meetingLinkRequired: 'MEETING_LINK_REQUIRED',
  meetingNoInvitees: 'MEETING_NO_INVITEES',
  meetingTooEarly: 'MEETING_TOO_EARLY',
  agendaAmendmentTooLate: 'AGENDA_AMENDMENT_TOO_LATE',
  quorumNotReached: 'QUORUM_NOT_REACHED',
  quorumWaitNotElapsed: 'QUORUM_WAIT_NOT_ELAPSED',
  agendaItemsPending: 'AGENDA_ITEMS_PENDING',
  agendaLimitReached: 'AGENDA_LIMIT_REACHED',
  qrTokenInvalid: 'QR_TOKEN_INVALID',
  resolutionVotesInvalid: 'RESOLUTION_VOTES_INVALID',
  resolutionPollNotClosed: 'RESOLUTION_POLL_NOT_CLOSED',
  minutesEmpty: 'MINUTES_EMPTY',
  errataLimitReached: 'ERRATA_LIMIT_REACHED',
  actionOwnerInvalid: 'ACTION_OWNER_INVALID',
  actionDuePast: 'ACTION_DUE_PAST',
  proxyNotAllowed: 'PROXY_NOT_ALLOWED',
  proxyHolderInvalid: 'PROXY_HOLDER_INVALID',
  proxySelf: 'PROXY_SELF',
  proxyDeadlinePassed: 'PROXY_DEADLINE_PASSED',
  proxyLimitReached: 'PROXY_LIMIT_REACHED',
  pollOptionsInvalid: 'POLL_OPTIONS_INVALID',
  pollSettingsInvalid: 'POLL_SETTINGS_INVALID',
  pollWindowInvalid: 'POLL_WINDOW_INVALID',
  pollNoEligibleVoters: 'POLL_NO_ELIGIBLE_VOTERS',
  electionSeatsInvalid: 'ELECTION_SEATS_INVALID',
  electionTimelineInvalid: 'ELECTION_TIMELINE_INVALID',
  electionConflictOfInterest: 'ELECTION_CONFLICT_OF_INTEREST',
  /** README D16: the officer must be an active member holding `governance.elections.view`. */
  electionOfficerInvalid: 'ELECTION_OFFICER_INVALID',
  electionRollEmpty: 'ELECTION_ROLL_EMPTY',
  electionBallotInvalid: 'ELECTION_BALLOT_INVALID',
  electionNoWinners: 'ELECTION_NO_WINNERS',
  nominationWindowClosed: 'NOMINATION_WINDOW_CLOSED',
  nominationNotEligible: 'NOMINATION_NOT_ELIGIBLE',
  nominationSponsorInvalid: 'NOMINATION_SPONSOR_INVALID',
  withdrawalDeadlinePassed: 'WITHDRAWAL_DEADLINE_PASSED',
  fileNotLinkable: 'FILE_NOT_LINKABLE',
  unitNotFound: 'UNIT_NOT_FOUND',
} as const;

/** Purge order (registry runs the highest first): before every module whose rows our FKs reference (08 units, 09 residents, 10, 14 = 105). */
export const PURGE_ORDER = 220;
/** Session variable the delete triggers accept during the module 05 purge (`trg_pv_no_delete`, `trg_ev_no_delete`). */
export const PURGE_SESSION_VAR = '@governance_purge';

// ------------------------------------------------------------------ part 22.4 additions (README 2 / 3.4)
/** Audit actions of 22.4 not in the 9.3 table: a DRAFT election deleted; a timeline stage move by `advance-elections` other than polling opened. */
export const AUDIT_ELECTIONS = {
  electionDeleted: 'governance.election.deleted',
  electionStageChanged: 'governance.election.stage_changed',
} as const;
/** Error codes added by 22.4: results asked for before the officer's count (officer) or the declaration (everyone else). */
export const ERR_ELECTIONS = {
  electionResultsHidden: 'ELECTION_RESULTS_HIDDEN',
} as const;
