import type {
  AddedVia,
  BlockReason,
  Direction,
  EmployerType,
  EndReason,
  ExitReason,
  Gender,
  HelpStatus,
  HelpType,
  IdDocumentType,
  LeaveStatus,
  LeaveType,
  LinkStatus,
  LoginRoleKey,
  OutMethod,
  PersonType,
  RecordStatus,
  RequestedVia,
  ReviewModeration,
  ReviewStatus,
  ShiftAttendance,
  ShiftStatus,
  StaffCategory,
  StaffStatus,
  SubmittedVia,
  TodayState,
  VerificationStatus,
  VerificationType,
  VisitMethod,
} from './staff.constants';
import type { LoginStatus } from './staff.ports';
import type { SummaryCounts } from './staff.rules';

/** Module 08 settings of 7.7, typed (read with `staffSettings(societyId)`). */
export interface ShiftTemplate {
  name: string;
  start: string;
  end: string;
}
export interface StaffSettings {
  helpRequiresApproval: boolean;
  helpMaxUnits: number;
  unitMaxHelps: number;
  entryRequiresVerification: boolean;
  absenceGraceMinutes: number;
  lateGraceMinutes: number;
  autoCloseHours: number;
  selfCheckInEnabled: boolean;
  staffAbsenceAlerts: boolean;
  verificationReminderDays: number[];
  policeVerificationValidityMonths: number;
  reviewMinDays: number;
  reviewModeration: ReviewModeration;
  shiftTemplates: ShiftTemplate[];
}

// ================================================================== RESPONSE CONTRACT (README); every part answers these shapes
export interface ScheduleDto {
  workDaysMask: number;
  slot1From: string;
  slot1To: string;
  slot2From: string | null;
  slot2To: string | null;
}
export interface CurrentVerificationDto {
  id: number;
  verificationType: VerificationType;
  status: RecordStatus;
  expiresOn: string | null;
}

// ------------------------------------------------------------------ staff (8.2 – 8.6)
export interface StaffItemDto {
  id: number;
  employeeCode: string | null;
  name: string;
  mobile: string | null;
  category: StaffCategory;
  designation: string | null;
  employerType: EmployerType;
  vendor: { id: number; name: string } | null;
  status: StaffStatus;
  joiningDate: string;
  verificationStatus: VerificationStatus;
  photoFileId: number | null;
  login: { roleKey: LoginRoleKey | null; status: LoginStatus } | null;
  insideNow: boolean;
  version: number;
}
export interface StaffDto extends StaffItemDto {
  gender: Gender | null;
  dateOfBirth: string | null;
  agencyStaffRef: string | null;
  defaultShiftName: string | null;
  defaultShiftStart: string | null;
  defaultShiftEnd: string | null;
  weeklyOffMask: number;
  emergencyContactName: string | null;
  emergencyContactMobile: string | null;
  address: string | null;
  notes: string | null;
  qrVersion: number;
}
export interface StaffDetailDto extends StaffDto {
  exitDate: string | null;
  exitReason: ExitReason | null;
  statusReason: string | null;
  blacklisted: boolean;
  currentVerifications: CurrentVerificationDto[];
  upcomingShifts: ShiftDto[];
  thisMonth: SummaryRowDto | null;
}
export interface StaffExitDto extends StaffDto {
  cancelledShifts: number;
  cancelledLeave: number;
  closedVisit: boolean;
  loginEnded: boolean;
}
export interface LoginInviteDto {
  staffId: number;
  userId: number;
  invitation: { id: number; status: 'PENDING'; expiresAt: string };
  loginRoleKey: LoginRoleKey;
}
export interface CredentialDto {
  personType: PersonType;
  personId: number;
  passcode: string;
  qrPayload: string;
  qrVersion: number;
}
export interface BlacklistResultDto {
  id: number;
  status: StaffStatus | HelpStatus;
  blacklistEntryId: number | null;
}

// ------------------------------------------------------------------ domestic help (8.9 – 8.14)
export interface HelpUnitRefDto {
  linkId: number;
  unitId: number;
  unitLabel: string;
  status: LinkStatus;
}
export interface HelpItemDto {
  id: number;
  name: string;
  mobile: string | null;
  helpType: HelpType;
  status: HelpStatus;
  verificationStatus: VerificationStatus;
  photoFileId: number | null;
  ratingAvg: string | null;
  ratingCount: number;
  units: HelpUnitRefDto[];
  insideNow: boolean;
  version: number;
}
export interface LinkDto {
  linkId: number;
  domesticHelpId: number;
  unitId: number;
  unitLabel: string;
  status: LinkStatus;
  schedule: ScheduleDto;
  notifyOnEntry: boolean;
  notifyOnExit: boolean;
  absenceAlert: boolean;
  absenceGraceMinutes: number | null;
  startDate: string;
  endDate: string | null;
  endReason: EndReason | null;
  addedVia: AddedVia;
  version: number;
}
export interface AbsenceDto {
  id: number;
  domesticHelpId: number;
  fromDate: string;
  toDate: string;
  leaveStatus: LeaveStatus;
  reason: string | null;
  reportedByMe?: boolean;
}
export interface HelpVisitBriefDto {
  id: number;
  workDate: string;
  inAt: string;
  outAt: string | null;
  missingExit: boolean;
  isOfflineCapture: boolean;
}
export interface HelpDetailDto extends HelpItemDto {
  gender: Gender | null;
  emergencyContactName: string | null;
  emergencyContactMobile: string | null;
  address: string | null;
  statusReason: string | null;
  addedVia: AddedVia;
  approvedAt: string | null;
  createdAt: string;
  links: LinkDto[];
  currentVerifications: CurrentVerificationDto[];
  recentVisits: HelpVisitBriefDto[];
  upcomingAbsences: AbsenceDto[];
  reviews: {
    linkId: number;
    unitLabel: string;
    ratingStars: number;
    reviewText: string | null;
    reviewStatus: ReviewStatus;
    reviewedAt: string | null;
  }[];
}
export interface ReviewItemDto {
  linkId: number;
  domesticHelpId: number;
  helpName: string;
  unitLabel: string;
  ratingStars: number;
  reviewText: string | null;
  reviewStatus: ReviewStatus;
  reviewedAt: string | null;
  reviewModerationNote: string | null;
  version: number;
}

// ------------------------------------------------------------------ verifications (8.15)
export interface VerificationDto {
  id: number;
  personType: PersonType;
  personId: number;
  personName: string;
  verificationType: VerificationType;
  status: RecordStatus;
  idDocumentType: IdDocumentType | null;
  idLast4: string | null;
  title: string | null;
  policeStation: string | null;
  referenceNo: string | null;
  submittedOn: string;
  verifiedOn: string | null;
  expiresOn: string | null;
  documentFileId: number | null;
  backFileId: number | null;
  rejectionReason: string | null;
  submittedVia: SubmittedVia;
  isCurrent: boolean;
  version: number;
}

// ------------------------------------------------------------------ roster, attendance, leave (8.16 – 8.18)
export interface ShiftDto {
  id: number;
  staffId: number;
  staffName: string;
  category: StaffCategory;
  dutyDate: string;
  shiftName: string;
  startTime: string;
  endTime: string;
  startAt: string;
  endAt: string;
  locationNodeId: number | null;
  postLabel: string | null;
  status: ShiftStatus;
  attendance: ShiftAttendance | null;
  note: string | null;
  cancelReason: string | null;
  version: number;
}
export interface VisitDto {
  id: number;
  personType: PersonType;
  personId: number;
  name: string;
  workDate: string;
  inAt: string;
  outAt: string | null;
  inMethod: VisitMethod;
  outMethod: OutMethod | null;
  gate: string | null;
  shift: { id: number; shiftName: string; startTime: string } | null;
  lateMinutes: number | null;
  isLate: boolean;
  workedMinutes: number | null;
  missingExit: boolean;
  isOfflineCapture: boolean;
  overrideReason: string | null;
  correctionReason: string | null;
  voided: boolean;
  version: number;
}
export interface InsideRowDto {
  visitId: number;
  personType: PersonType;
  personId: number;
  name: string;
  label: string;
  photoFileId: number | null;
  inAt: string;
  gate: string | null;
  units: string[];
}
export interface InsideDto {
  staff: InsideRowDto[];
  help: InsideRowDto[];
}
export interface SummaryRowDto extends SummaryCounts {
  staffId: number;
  name: string;
  category: StaffCategory;
  employerType: EmployerType;
}
export interface SummaryDto {
  month: string;
  lateGraceMinutes: number;
  items: SummaryRowDto[];
  totals: {
    staff: number;
    scheduledShifts: number;
    presentShifts: number;
    absentShifts: number;
    onLeaveShifts: number;
    upcomingShifts: number;
  };
}
export interface LeaveDto {
  id: number;
  personType: PersonType;
  personId: number;
  name: string;
  leaveType: LeaveType;
  leaveFrom: string;
  leaveTo: string;
  isHalfDay: boolean;
  leaveDays: string;
  leaveStatus: LeaveStatus;
  leaveReason: string | null;
  requestedVia: RequestedVia | null;
  requestedByName: string | null;
  decidedByName: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  affectedShifts: number;
  createdAt: string;
  version: number;
}

// ------------------------------------------------------------------ resident (8.19 – 8.22)
export interface MeHelpLinkDto {
  linkId: number;
  unitId: number;
  unitLabel: string;
  status: LinkStatus;
  help: {
    id: number;
    name: string;
    helpType: HelpType;
    mobile: string | null;
    photoFileId: number | null;
    status: HelpStatus;
    verificationStatus: VerificationStatus;
    ratingAvg: string | null;
    ratingCount: number;
  };
  schedule: ScheduleDto;
  notifyOnEntry: boolean;
  notifyOnExit: boolean;
  absenceAlert: boolean;
  absenceGraceMinutes: number | null;
  startDate: string;
  endDate: string | null;
  today: { state: TodayState; lastInAt: string | null; lastOutAt: string | null };
  myReview: { ratingStars: number; reviewText: string | null; reviewStatus: ReviewStatus } | null;
  canReview: boolean;
  version: number;
}
export interface MeHelpLinkDetailDto extends MeHelpLinkDto {
  reviews: { ratingStars: number; reviewText: string | null; reviewedAt: string | null }[];
  absences: AbsenceDto[];
}
export type LookupResultDto =
  | {
      found: true;
      helpId: number;
      displayName: string;
      helpType: HelpType;
      photoFileId: number | null;
      verificationStatus: VerificationStatus;
      ratingAvg: string | null;
      ratingCount: number;
      canAdd: boolean;
      reason?: 'NOT_AVAILABLE' | 'ALREADY_LINKED';
    }
  | { found: false };

// ------------------------------------------------------------------ gate and work (8.23 – 8.25)
export interface PersonCardDto {
  personType: PersonType;
  personId: number;
  name: string;
  label: string;
  photoFileId: number | null;
  status: StaffStatus | HelpStatus;
  verificationStatus: VerificationStatus;
  mobile: string | null;
  units: string[];
  todaySchedule: { unitLabel: string | null; from: string; to: string }[];
  insideNow: boolean;
  openVisitId: number | null;
  canEnter: boolean;
  blockReason: BlockReason | null;
  onAbsenceToday: boolean;
}
export interface VisitEventDto {
  visitId: number;
  personType: PersonType;
  personId: number;
  direction: Direction;
  inAt: string;
  outAt: string | null;
  isOfflineCapture: boolean;
  lateMinutes: number | null;
  notifiedUnits: number;
  replayed: boolean;
}
export interface WorkMeDto {
  staffId: number;
  name: string;
  mobile: string;
  category: StaffCategory;
  status: StaffStatus;
  employerType: EmployerType;
  vendorName: string | null;
  photoFileId: number | null;
  todayShifts: ShiftDto[];
  insideNow: boolean;
  openVisitInAt: string | null;
  selfCheckInEnabled: boolean;
}

// ------------------------------------------------------------------ 8.26 service API
export interface AssignableStaff {
  staffId: number;
  name: string;
  category: StaffCategory;
  userId: number | null;
  employerType: EmployerType;
}
export interface StaffSummary {
  id: number;
  name: string;
  category: StaffCategory;
  status: StaffStatus;
  userId: number | null;
}
export interface StaffToday {
  shiftsScheduled: number;
  staffPresent: number;
  staffAbsent: number;
  staffInside: number;
  helpsInside: number;
  helpVisits: number;
}
export interface AttendanceRegisterRow extends SummaryRowDto {
  maskedMobile: string | null;
}
export interface HelpForUnit {
  linkId: number;
  unitId: number;
  name: string;
  helpType: HelpType;
  todayState: TodayState;
}
