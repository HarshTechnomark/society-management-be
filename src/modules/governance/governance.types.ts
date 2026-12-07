import type {
  ActionStatus,
  AgendaOutcome,
  AttendanceMark,
  AttendanceMode,
  AttendanceSource,
  AttendeeCapacity,
  CandidateRules,
  CandidateStatus,
  ChoiceType,
  Consent,
  CountBasis,
  ElectionStatus,
  EligibleAs,
  InviteeScope,
  LinkedEntityType,
  MeetingMode,
  MeetingStatus,
  MeetingType,
  MinutesStatus,
  PassRule,
  PollAudience,
  PollKind,
  PollOutcome,
  PollStatus,
  ProxyStatus,
  QuorumRule,
  ResolutionKind,
  ResolutionStatus,
  ResultVisibility,
  RollState,
  Rsvp,
  SeatCategory,
  SpecialMajority,
  VoterRules,
} from './governance.constants';

/**
 * Types of module 22: the settings bundle and the RESPONSE CONTRACT (README section 3). Instants are ISO 8601 UTC strings, dates
 * `YYYY-MM-DD` (society time), money integer paise. Every detail and write response carries `version`. Parts build exactly these shapes and
 * may ADD fields (README first); they never rename or drop one.
 */

/** Section 7.11 settings with defaults applied (`governanceSettings(societyId)`). */
export interface GovernanceSettings {
  noticeDaysAgm: number;
  noticeDaysSgm: number;
  noticeDaysCommittee: number;
  noticeDaysSubCommittee: number;
  noticeDaysAdjourned: number;
  shortNoticeCommittee: boolean;
  agmDueMonths: number;
  tenantsMayVote: boolean;
  defaultVoteBasis: CountBasis;
  quorumRules: Record<MeetingType, QuorumRule>;
  quorumWaitMinutes: number;
  adjournedQuorum: 'SAME' | 'NONE';
  specialMajority: SpecialMajority;
  chairCastingVote: boolean;
  proxyMeetings: boolean;
  proxyElections: boolean;
  proxyDeadlineHours: number;
  proxyMaxPerHolder: number;
  proxyCountsForQuorum: boolean;
  qrTokenSeconds: number;
  meetingReminderHours: number[];
  minutesApprovalDays: number;
  minutesVisibleToMembers: boolean;
  actionReminderDays: number;
  actionEscalationDays: number;
  anonymousMinBallots: number;
  formalVoteReauth: boolean;
  maxDuesPaise: number;
  electionMinStageHours: number;
}

export interface UserRef {
  id: number;
  name: string;
}
export interface Page<T> {
  data: T[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
}

// ------------------------------------------------------------------ meetings (22.1, 22.2)
export interface MeetingListItem {
  id: number;
  meetingNo: string | null;
  meetingType: MeetingType;
  title: string;
  mode: MeetingMode;
  venue: string | null;
  scheduledStartAt: string;
  scheduledEndAt: string | null;
  status: MeetingStatus;
  financialYear: string;
  minutesStatus: MinutesStatus;
  inviteeCount: number;
  agendaCount: number;
  parentMeetingId: number | null;
}
export interface MeetingDetail extends MeetingListItem {
  description: string | null;
  onlineLink: string | null;
  inviteeScope: InviteeScope;
  countBasis: CountBasis;
  agendaTemplate: 'NONE' | 'AGM_STANDARD';
  /** The meeting's quorum rule snapshot, else the society setting for its type (README 3.1, FE follow-up). */
  quorumRule: QuorumRule | null;
  agendaRevision: number;
  noticeDaysRequired: number | null;
  shortNoticeReason: string | null;
  noticePublishedAt: string | null;
  noticeId: number | null;
  noticeDocumentId: number | null;
  /** Earliest valid date if published today (BR-22-2), for the Publish dialog; null once published. */
  earliestValidDate: string | null;
  startedAt: string | null;
  closedAt: string | null;
  adjournedAt: string | null;
  cancelledAt: string | null;
  adjournReason: string | null;
  cancelReason: string | null;
  eligibleCount: number | null;
  quorumRequired: number | null;
  quorumReachedAt: string | null;
  minutesDueBy: string | null;
  parent: { id: number; meetingNo: string | null } | null;
  child: { id: number; status: MeetingStatus } | null;
  rsvpCounts: Record<Rsvp, number>;
  createdBy: UserRef | null;
  version: number;
}
export interface AgendaItemView {
  id: number;
  seq: number;
  title: string;
  description: string | null;
  presenter: UserRef | null;
  notes: string | null;
  outcome: AgendaOutcome;
  requiresResolution: boolean;
  resolutionKind: ResolutionKind | null;
  draftResolutionText: string | null;
  addedAfterPublish: boolean;
  attachments: { id: number; name: string; contentType: string }[];
  durationMinutes: number | null;
  resolution: { id: number; resolutionNo: string; status: ResolutionStatus } | null;
  poll: { id: number; status: PollStatus } | null;
  version: number;
}
export interface ActionItemView {
  id: number;
  meeting: { id: number; meetingNo: string | null; title: string };
  parentItemId: number | null;
  title: string;
  owner: UserRef;
  dueDate: string;
  actionStatus: ActionStatus;
  overdue: boolean;
  completedAt: string | null;
  completionNote: string | null;
  cancelReason: string | null;
  version: number;
}
export interface AttendeeView {
  id: number;
  userId: number;
  personName: string;
  unit: { id: number; label: string } | null;
  capacity: AttendeeCapacity;
  hasVote: boolean;
  rsvp: Rsvp;
  rsvpAt: string | null;
  attendance: AttendanceMark;
  attendanceMode: AttendanceMode | null;
  attendanceSource: AttendanceSource | null;
  checkedInAt: string | null;
  countsForQuorum: boolean;
  proxy: {
    status: ProxyStatus;
    holder: { attendeeId: number; personName: string } | null;
    fileId: number | null;
    submittedAt: string | null;
    verifiedAt: string | null;
    rejectReason: string | null;
  };
  version: number;
}
export interface QuorumView {
  countBasis: CountBasis;
  eligibleCount: number;
  quorumRequired: number;
  presentCount: number;
  reached: boolean;
  reachedAt: string | null;
}
export interface ResolutionView {
  id: number;
  resolutionNo: string;
  meeting: { id: number; meetingNo: string | null; meetingType: MeetingType; title: string };
  agendaItemId: number | null;
  resolutionKind: ResolutionKind;
  text: string;
  proposer: { attendeeId: number; personName: string } | null;
  seconder: { attendeeId: number; personName: string } | null;
  voteSource: 'MANUAL' | 'POLL';
  pollId: number | null;
  votesFor: number;
  votesAgainst: number;
  votesAbstain: number;
  votingPresent: number;
  castingVote: 'FOR' | 'AGAINST' | null;
  status: ResolutionStatus;
  withdrawReason: string | null;
  decidedAt: string;
  linkedEntityType: LinkedEntityType | null;
  linkedEntityId: number | null;
  amountPaise: number | null;
  isLocked: boolean;
  version: number;
}
export interface MinutesView {
  status: MinutesStatus;
  text: string | null;
  approvedAt: string | null;
  approvedBy: UserRef | null;
  contentHash: string | null;
  errata: { at: string; by: UserRef | null; text: string }[];
  documentId: number | null;
  dueBy: string | null;
  approvalRequestId: number | null;
  returnComment: string | null;
  version: number;
}

// ------------------------------------------------------------------ polls (22.3)
export interface PollOptionView {
  id: number;
  seq: number;
  label: string;
  isAbstain: boolean;
  isPassOption: boolean;
}
export interface PollListItem {
  id: number;
  title: string;
  pollKind: PollKind;
  audience: PollAudience;
  voteBasis: CountBasis;
  isAnonymous: boolean;
  status: PollStatus;
  opensAt: string | null;
  closesAt: string | null;
  eligibleCount: number;
  ballotsCast: number;
  outcome: PollOutcome | null;
  meetingId: number | null;
}
export interface PollDetail extends PollListItem {
  description: string | null;
  choiceType: ChoiceType;
  minChoices: number;
  maxChoices: number;
  buildingIds: number[] | null;
  allowVoteChange: boolean;
  resultVisibility: ResultVisibility;
  resultsPublishedAt: string | null;
  eligibilityRules: { duesCleared: boolean; maxDuesPaise: number } | null;
  passRule: PassRule;
  minParticipationBp: number | null;
  proxyAllowed: boolean;
  agendaItemId: number | null;
  options: PollOptionView[];
  openedAt: string | null;
  closedAt: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
  rollFrozenAt: string | null;
  rollHash: string | null;
  resultHash: string | null;
  integrityStatus: 'UNCHECKED' | 'OK' | 'MISMATCH';
  version: number;
}
export interface PollRollRow {
  id: number;
  voterKey: string;
  unitLabel: string | null;
  personName: string | null;
  state: RollState;
  eligibleAs: EligibleAs;
  ineligibleReason: string | null;
  castAt: string | null;
  proxyStatus: ProxyStatus;
  /** Added by 22.3 (FE part B): channel, proxy holder and proxy details, row version. */
  castChannel: 'SELF' | 'PROXY' | null;
  proxyHolder: { id: number; name: string } | null;
  proxyHolderVoterId: number | null;
  proxyHolderName: string | null;
  proxyFileId: number | null;
  proxySubmittedAt: string | null;
  proxyVerifiedAt: string | null;
  proxyRejectReason: string | null;
  version: number;
}
export interface PollResults {
  status: PollStatus;
  outcome: PollOutcome | null;
  ballotsCast: number;
  eligibleCount: number;
  options: {
    id: number;
    label: string;
    voteCount: number;
    percent: string;
    isAbstain: boolean;
    isPassOption: boolean;
  }[];
  fewBallots: boolean;
  resultHash: string | null;
  /** Added by 22.3 (FE part B). */
  resultsPublishedAt: string | null;
}
/** `GET /me/polls/:id`: no counters unless `results` is allowed (BR-22-47). */
export interface MyPollView {
  poll: Omit<PollDetail, 'rollHash' | 'resultHash' | 'integrityStatus' | 'eligibleCount' | 'ballotsCast'>;
  /** null while the poll is SCHEDULED (the roll is frozen when it opens). */
  myRow: {
    id: number;
    voterKey: string;
    state: RollState;
    /** Reason code when INELIGIBLE / REMOVED (DUES, NO_LOGIN, OWNERSHIP_ENDED); never an amount. */
    myIneligibleReason: string | null;
    castAt: string | null;
    proxyStatus: ProxyStatus;
    /** Added by 22.3: proxy details of the caller's row (FE `mapProxy`). */
    proxyHolder: { id: number; name: string } | null;
    proxyHolderVoterId: number | null;
    proxyHolderName: string | null;
    proxyFileId: number | null;
    proxySubmittedAt: string | null;
    proxyVerifiedAt: string | null;
    proxyRejectReason: string | null;
  } | null;
  hasVoted: boolean;
  /** Only on a NAMED poll: the caller's own choice (BR-22-80). */
  myChoiceOptionIds: number[] | null;
  canVote: boolean;
  /** FORMAL poll with `governance.formalVoteReauth` and no recent sign-in: the screen asks for an OTP first (BR-22-81). */
  needsReauth: boolean;
  /** Added by 22.3: last moment to appoint a proxy (`closesAt − proxyDeadlineHours`), null when proxies are off. */
  proxyDeadlineAt: string | null;
  /** Added by 22.3: VERIFIED proxies the caller holds; vote for one with `POST /me/polls/:id/votes { optionIds, onBehalfOfVoteId }`. */
  heldProxies: { voteId: number; voterKey: string; label: string; state: RollState }[];
  results: PollResults | null;
}

// ------------------------------------------------------------------ elections (22.4)
export interface ElectionListItem {
  id: number;
  title: string;
  status: ElectionStatus;
  totalSeats: number;
  pollingOpensAt: string;
  pollingClosesAt: string;
  eligibleCount: number;
  ballotsCast: number;
  isUnopposed: boolean;
  returningOfficer: UserRef;
}
export interface ElectionDetail extends ElectionListItem {
  description: string | null;
  seatCategories: SeatCategory[];
  voterRules: VoterRules;
  candidateRules: CandidateRules;
  voteBasis: CountBasis;
  proxyAllowed: boolean;
  termStartDate: string | null;
  termEndDate: string | null;
  announcedAt: string | null;
  nominationsOpenAt: string;
  nominationsCloseAt: string;
  scrutinyEndsAt: string;
  withdrawalDeadlineAt: string;
  rollFrozenAt: string | null;
  rollHash: string | null;
  blankBallots: number;
  countFinalisedAt: string | null;
  resultsDeclaredAt: string | null;
  committeeTermId: number | null;
  cancelReason: string | null;
  cancelledAt: string | null;
  /** The caller is the assigned returning officer (shows the officer desk). */
  isReturningOfficer: boolean;
  /** Stored draws of lots (BR-22-66): witness, order, time. */
  tieBreaks: {
    categoryKey: string;
    witnessName: string;
    candidateIds: number[];
    order: number[];
    at: string;
    by: UserRef | null;
  }[];
  integrityStatus: 'UNCHECKED' | 'OK' | 'MISMATCH';
  version: number;
}
export interface CandidateView {
  id: number;
  userId: number;
  candidateName: string;
  unit: { id: number; label: string };
  seatCategoryKey: string;
  status: CandidateStatus;
  manifesto: string | null;
  photoFileId: number | null;
  /** Officer / admin views only. */
  proposer?: { voteId: number; name: string | null; consent: Consent };
  seconder?: { voteId: number; name: string | null; consent: Consent };
  filedBy?: 'SELF' | 'ADMIN';
  rejectReason?: string | null;
  eligibilityCheck?: Record<string, unknown> | null;
  /** Only after the count (officer) or declaration (everyone): BR-22-65. */
  voteCount?: number;
  finalRank?: number | null;
  tieFlag?: boolean;
  version: number;
}
export interface ElectionTally {
  categories: {
    key: string;
    label: string;
    seats: number;
    contested: boolean;
    candidates: { id: number; name: string; voteCount: number; rank: number; tieFlag: boolean }[];
    tiePending: boolean;
  }[];
  ballotsCast: number;
  blankBallots: number;
  resultHash: string | null;
  status: ElectionStatus;
  eligibleCount: number;
  /** Winners once declared (empty before): one per seat, by category and rank. */
  elected: { candidateId: number; userId: number; name: string; seatCategoryKey: string; rank: number }[];
  committeeTermId: number | null;
  resultsDeclaredAt: string | null;
}

// ------------------------------------------------------------------ resident home (22.5)
export interface GovernanceHome {
  upcomingMeetings: {
    id: number;
    title: string;
    meetingType: MeetingType;
    scheduledStartAt: string;
    mode: MeetingMode;
    myRsvp: Rsvp;
  }[];
  openPolls: { id: number; title: string; closesAt: string | null; hasVoted: boolean }[];
  election: {
    id: number;
    title: string;
    status: ElectionStatus;
    nextDeadlineAt: string | null;
    canVote: boolean;
    hasVoted: boolean;
  } | null;
  latestResolutions: { resolutionNo: string; text: string; status: ResolutionStatus; decidedAt: string }[];
  myActionItems: {
    id: number;
    title: string;
    dueDate: string;
    actionStatus: ActionStatus;
    overdue: boolean;
  }[];
  /** Names of blocks that failed (each block fails independently, 8.8). */
  errors: string[];
}

// ------------------------------------------------------------------ public API (8.30)
export interface ReadOpts {
  page?: number;
  limit?: number;
}
export interface ResolutionRef {
  id: number;
  resolutionNo: string;
  status: 'PASSED' | 'FAILED' | 'WITHDRAWN';
  text: string;
  amountPaise: number | null;
  decidedAt: string;
}
