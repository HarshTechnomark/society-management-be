import type {
  AccessMode,
  AppealOutcome,
  CertificateRequestStatus,
  CertificateType,
  CessationReason,
  ComplianceCategory,
  ComplianceItemStatus,
  ComplianceItemType,
  DocumentCategory,
  DocumentJobStatus,
  DocumentStatus,
  DuesPolicy,
  ExportFormat,
  MemberClass,
  MemberEntrySource,
  MemberEntryStatus,
  NominationStatus,
  NomineeRelationship,
  OccurrenceStatus,
  PackKind,
  PdfStatus,
  RaisedBy,
  Recurrence,
  RegisterKind,
  RequesterRole,
  Requesters,
  RetentionClass,
  RuleCategory,
  RuleStatus,
  ShareAction,
  ShareCertificateStatus,
  ShareCertificateType,
  ViewerClass,
  ViolationDecision,
  ViolationSource,
  ViolationStatus,
} from './documents.constants';

/**
 * Response shapes of README section 3 (the contract). Parts build these; the FE mirrors them. A part may ADD a field (README first), never
 * rename or drop one. Instants are ISO strings, dates `YYYY-MM-DD`, money integer paise, percentages strings with 2 decimals.
 */
export interface Person {
  id: number;
  name: string;
}
export interface Page<T> {
  data: T[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
}
export interface DownloadUrl {
  url: string;
  expiresAt: string;
  fileName: string;
  versionNo?: number;
}
/** Section 2.2 settings with module 08 defaults applied (`documentsSettings(societyId)`). */
export interface DocumentsSettings {
  expiryReminderDays: number[];
  quotaWarnPercent: number;
  certificatesConfig: Record<CertificateType, CertificateTypeConfigView>;
  feePayWithinDays: number;
  sharesPerUnit: number;
  shareFaceValuePaise: number;
  formLabelMembers: string;
  formLabelShares: string;
  repeatWindowDays: number;
  requireNoticeBeforeFine: boolean;
  noticeResponseDays: number;
  appealDays: number;
  fineDueDays: number;
  escalateAtOffence: number;
  escalateSecretaryDays: number;
  escalateChairmanDays: number;
}
export interface CertificateTypeConfigView {
  enabled: boolean;
  feePaise: number;
  duesPolicy: DuesPolicy;
  requesters: Requesters;
  validityDays: number | null;
}

// ------------------------------------------------------------------ 3.1 library
export interface FolderNode {
  id: number;
  parentId: number | null;
  name: string;
  description: string | null;
  systemKey: string | null;
  accessMode: AccessMode;
  roleKeys: string[] | null;
  depth: number;
  sortOrder: number;
  legalHold: boolean;
  legalHoldReason: string | null;
  legalHoldAt: string | null;
  documentCount: number;
  canManage: boolean;
  version: number;
  children: FolderNode[];
}
export interface CurrentVersionBrief {
  versionNo: number;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
}
export interface DocumentListItem {
  id: number;
  folderId: number;
  folderName: string;
  title: string;
  category: DocumentCategory;
  tags: string[];
  documentNo: string | null;
  financialYear: string | null;
  validFrom: string | null;
  validUntil: string | null;
  status: DocumentStatus;
  versionCount: number;
  currentVersion: CurrentVersionBrief | null;
  legalHold: boolean;
  retentionClass: RetentionClass;
  sourceManaged: boolean;
  createdAt: string;
  updatedAt: string;
  version: number;
}
export interface DocumentVersionView {
  versionNo: number;
  fileId: number;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string | null;
  changeNote: string | null;
  restoredFromVersionNo: number | null;
  isCurrent: boolean;
  purged: boolean;
  createdAt: string;
  createdBy: Person | null;
}
export interface DocumentDetail extends DocumentListItem {
  description: string | null;
  archivedAt: string | null;
  archiveReason: string | null;
  purgedAt: string | null;
  retainUntil: string | null;
  legalHoldReason: string | null;
  legalHoldAt: string | null;
  legalHoldBy: Person | null;
  heldByFolder: { id: number; name: string } | null;
  source: { module: string; type: string; id: number } | null;
  createdBy: Person | null;
  versions: DocumentVersionView[];
}
export interface AccessLogRow {
  at: string;
  userId: number | null;
  userName: string | null;
  viewerClass: ViewerClass;
  versionNo: number;
}
export interface StorageView {
  usedBytes: number;
  limitBytes: number | null;
  percent: number | null;
  warnPercent: number;
  byPurpose: { purpose: string; bytes: number }[];
  byCategory: { category: DocumentCategory; bytes: number }[];
}
export type ExpiringDocument = DocumentListItem & { daysLeft: number };
export interface PackView {
  id: number;
  kind: PackKind;
  status: DocumentJobStatus;
  financialYears: string[] | null;
  documentCount: number | null;
  fileId: number | null;
  url: string | null;
  expiresAt: string | null;
  errorCode: string | null;
  createdAt: string;
  completedAt: string | null;
}
export interface ResidentDocumentItem {
  id: number;
  title: string;
  category: DocumentCategory;
  financialYear: string | null;
  folderId: number;
  folderName: string;
  versionNo: number;
  versionDate: string;
  updatedAt: string;
}

// ------------------------------------------------------------------ 3.2 certificates
export interface CertificateTypeView {
  certificateType: CertificateType;
  label: string;
  enabled: boolean;
  feePaise: number;
  duesPolicy: DuesPolicy;
  requesters: Requesters;
  validityDays: number | null;
  templateVersion: number;
  needsRegisters: boolean;
}
export interface ResidentCertificateType {
  certificateType: CertificateType;
  label: string;
  feePaise: number;
  validityDays: number | null;
  blocksOnDues: boolean;
  units: { unitId: number; unitLabel: string; allowed: boolean; reasonCode: string | null }[];
}
export interface CertificateRequestItem {
  id: number;
  unitId: number;
  unitLabel: string;
  certificateType: CertificateType;
  typeLabel: string;
  status: CertificateRequestStatus;
  requesterResidentId: number;
  requesterName: string;
  requesterRole: RequesterRole;
  raisedBy: RaisedBy;
  purposeText: string | null;
  details: Record<string, unknown>;
  duesPolicy: DuesPolicy;
  duesBalancePaise: number | null;
  feePaise: number;
  feeInvoiceId: number | null;
  feeInvoiceNo: string | null;
  /** Live status of the fee invoice (module 11: `ISSUED`, `PARTIALLY_PAID`, `PAID`, `CANCELLED`, ...); null without a fee invoice. */
  feeInvoiceStatus: string | null;
  feePaidAt: string | null;
  certificateNo: string | null;
  issuedOn: string | null;
  validUntil: string | null;
  pdfStatus: PdfStatus;
  verifyCode: string | null;
  shareCertificateId: number | null;
  revokedAt: string | null;
  createdAt: string;
  version: number;
}
export interface CertificateRequestDetail extends CertificateRequestItem {
  decisionNote: string | null;
  revokeReason: string | null;
  feeWaiveReason: string | null;
  cancelledAt: string | null;
  approval: { id: number; status: string } | null;
  timeline: { at: string; status: string; note: string | null }[];
  canCancel: boolean;
  canDownload: boolean;
}
export type ResidentCertificateRequestItem = Omit<
  CertificateRequestItem,
  'duesBalancePaise' | 'verifyCode' | 'requesterResidentId'
>;
export type ResidentCertificateRequestDetail = Omit<
  CertificateRequestDetail,
  'duesBalancePaise' | 'verifyCode' | 'requesterResidentId'
>;
export interface BulkCertificateResult {
  created: { unitId: number; id: number }[];
  failed: { unitId: number; code: string; message: string }[];
}
export type VerifyResult =
  | {
      kind: 'CERTIFICATE';
      societyName: string;
      certificateNo: string;
      certificateType: CertificateType;
      typeLabel: string;
      unitLabel: string;
      holderNameMasked: string;
      issuedOn: string;
      validUntil: string | null;
      status: 'VALID' | 'REVOKED' | 'EXPIRED';
      revokedOn: string | null;
      pdfSha256: string | null;
    }
  | {
      kind: 'SHARE';
      societyName: string;
      certificateNo: string;
      shareCount: number;
      unitLabel: string;
      holderNameMasked: string;
      issuedOn: string;
      status: 'VALID' | 'CANCELLED' | 'SUPERSEDED' | 'TRANSFERRED';
      pdfSha256: string | null;
    };

// ------------------------------------------------------------------ 3.3 registers and share certificates
export interface MemberEntryView {
  id: number;
  registerNo: number;
  unitId: number;
  unitLabel: string;
  residentId: number;
  memberName: string;
  fatherOrSpouseName: string | null;
  address: string;
  occupation: string | null;
  memberClass: MemberClass;
  admissionDate: string;
  entryDate: string;
  admissionResolutionNo: string | null;
  entranceFeePaise: number;
  sharesHeld: number;
  shareNoFrom: number | null;
  shareNoTo: number | null;
  amountPaidPaise: number;
  shareCertificate: { id: number; certificateNo: string | null; status: ShareCertificateStatus } | null;
  status: MemberEntryStatus;
  ceasedOn: string | null;
  cessationReason: CessationReason | null;
  sourceType: MemberEntrySource;
  ownershipTransferId: number | null;
  notes: string | null;
  nomineeNames: string[];
  createdAt: string;
  version: number;
}
export interface NomineeView {
  id: number;
  seqNo: number;
  nomineeName: string;
  relationship: NomineeRelationship;
  nomineeDateOfBirth: string | null;
  nomineeAddress: string;
  nomineeMobile: string | null;
  sharePercent: string;
  guardianName: string | null;
}
export interface NominationSetView {
  setNo: number;
  status: NominationStatus;
  nominationDate: string;
  witnessName: string | null;
  formFileId: number | null;
  revokedOn: string | null;
  revokeReason: string | null;
  effectedOn: string | null;
  nominees: NomineeView[];
}
export interface MemberEntryDetail extends MemberEntryView {
  nominationSets: NominationSetView[];
}
export interface CeaseResult {
  ceased: MemberEntryView;
  promoted: MemberEntryView | null;
}
export type ImportResult =
  | {
      valid: number;
      invalid: number;
      errors: { row: number; field: string; code: string; message: string }[];
    }
  | { imported: number; entryIds: number[] };
export interface RegisterExportView {
  id: number;
  register: RegisterKind;
  format: ExportFormat;
  asOn: string | null;
  status: DocumentJobStatus;
  url: string | null;
  expiresAt: string | null;
  errorCode: string | null;
  createdAt: string;
  completedAt: string | null;
}
export interface ShareHolderView {
  registerEntryId: number;
  residentId: number;
  name: string;
  memberClass: MemberClass;
}
export interface ShareCertificateView {
  id: number;
  unitId: number;
  unitLabel: string;
  certificateType: ShareCertificateType;
  certificateNo: string | null;
  status: ShareCertificateStatus;
  holders: ShareHolderView[];
  holderNames: string;
  sharesCount: number;
  shareNoFrom: number;
  shareNoTo: number;
  faceValuePaise: number;
  totalValuePaise: number;
  paidUpPaise: number;
  issueDate: string | null;
  pendingAction: ShareAction | null;
  pdfStatus: PdfStatus;
  createdAt: string;
  version: number;
}
type CertRef = { id: number; certificateNo: string | null } | null;
export interface ShareCertificateDetail extends ShareCertificateView {
  duplicateOf: CertRef;
  previousCertificate: CertRef;
  supersededBy: CertRef;
  duplicateReason: string | null;
  indemnityFileId: number | null;
  supersededOn: string | null;
  transferredOn: string | null;
  endorsementText: string | null;
  cancelledOn: string | null;
  cancelReason: string | null;
  approvalRequestId: number | null;
  decisionNote: string | null;
  verifyCode: string | null;
  ownershipTransferId: number | null;
}
export interface MyMembershipView {
  units: {
    unitId: number;
    unitLabel: string;
    entry: {
      id: number;
      registerNo: number;
      memberName: string;
      memberClass: MemberClass;
      admissionDate: string;
      sharesHeld: number;
      shareNoFrom: number | null;
      shareNoTo: number | null;
      status: MemberEntryStatus;
    } | null;
    shareCertificate: {
      id: number;
      certificateNo: string | null;
      certificateType: ShareCertificateType;
      holderNames: string;
      sharesCount: number;
      shareNoFrom: number;
      shareNoTo: number;
      issueDate: string | null;
      pdfReady: boolean;
    } | null;
    nominationsCount: number;
    activeNominationSetNo: number | null;
  }[];
}

// ------------------------------------------------------------------ 3.4 rule book and violations
export interface EscalationStepView {
  offenceNo: number;
  multiplierPercent: number;
}
export interface RuleSummary {
  ruleKey: string;
  title: string;
  category: RuleCategory;
  isSystem: boolean;
  latestVersionNo: number;
  latestStatus: RuleStatus;
  published: { id: number; versionNo: number; effectiveFrom: string; version: number } | null;
  draft: { id: number; versionNo: number; version: number } | null;
  openViolations: number;
}
export interface RuleView {
  id: number;
  ruleKey: string;
  versionNo: number;
  title: string;
  category: RuleCategory;
  body: string;
  status: RuleStatus;
  effectiveFrom: string | null;
  publishedAt: string | null;
  publishedBy: Person | null;
  retiredAt: string | null;
  retireReason: string | null;
  isFineable: boolean;
  defaultFinePaise: number;
  maxFinePaise: number;
  firstOffenceWarning: boolean;
  escalation: EscalationStepView[];
  requiresAck: boolean;
  ackNoticeId: number | null;
  bylawRef: string | null;
  resolutionRef: string | null;
  isSystem: boolean;
  createdBy: Person | null;
  createdAt: string;
  updatedAt: string;
  version: number;
  history: {
    id: number;
    versionNo: number;
    status: RuleStatus;
    effectiveFrom: string | null;
    publishedAt: string | null;
    retiredAt: string | null;
  }[];
}
export interface AckSummary {
  noticeId: number | null;
  audience: number;
  acknowledged: number;
  percent: string;
}
export interface MyRuleBook {
  rules: {
    id: number;
    ruleKey: string;
    versionNo: number;
    title: string;
    category: RuleCategory;
    body: string;
    effectiveFrom: string | null;
    isFineable: boolean;
    defaultFinePaise: number;
    requiresAck: boolean;
    noticeId: number | null;
    acknowledgedAt: string | null;
  }[];
  bylaws: { folderId: number; documents: { id: number; title: string; versionDate: string }[] } | null;
}
export interface ViolationView {
  id: number;
  unitId: number;
  unitLabel: string;
  offenderResidentId: number | null;
  offenderName: string | null;
  rule: {
    id: number;
    ruleKey: string;
    versionNo: number;
    title: string;
    isFineable: boolean;
    maxFinePaise: number;
  };
  source: ViolationSource;
  refType: string | null;
  refId: number | null;
  status: ViolationStatus;
  occurredOn: string;
  description: string;
  location: string | null;
  reportedBy: Person | null;
  reportedAt: string;
  evidence?: { fileId: number; name: string; contentType: string }[];
  noticeIssuedAt: string | null;
  noticeMessage?: string | null;
  responseDueOn: string | null;
  responseText?: string | null;
  respondedAt: string | null;
  hearingAt: string | null;
  hearingVenue: string | null;
  offenceNo: number | null;
  /** Open violations: the offence number a decision would give now (BR-23-55); null once decided (see `offenceNo`). */
  suggestedOffenceNo: number | null;
  suggestedFinePaise: number | null;
  isRepeatOffender: boolean;
  decision: ViolationDecision | null;
  decidedOn: string | null;
  decidedBy: Person | null;
  decisionNote: string | null;
  baseFinePaise: number | null;
  multiplierPercent: number | null;
  finePaise: number | null;
  waivedPaise: number;
  waivedPercent: string | null;
  invoiceId: number | null;
  invoiceNo: string | null;
  fineDueOn: string | null;
  appealUntil: string | null;
  appealFiledAt: string | null;
  appealText?: string | null;
  appealOutcome: AppealOutcome | null;
  appealDecidedAt: string | null;
  approval: { id: number; status: string } | null;
  closedAt: string | null;
  createdAt: string;
  version: number;
}
export type ResidentViolationView = Omit<
  ViolationView,
  'reportedBy' | 'decidedBy' | 'refType' | 'refId' | 'suggestedOffenceNo' | 'suggestedFinePaise' | 'approval'
> & { canRespond: boolean; canAppeal: boolean };

// ------------------------------------------------------------------ 3.5 compliance
export interface ComplianceTemplateView {
  templateKey: string;
  title: string;
  itemType: ComplianceItemType;
  category: ComplianceCategory;
  recurrence: Recurrence;
  relativeMonths: number | null;
  relativeDays: number | null;
  leadDays: number;
  reminderDays: number[];
  evidenceRequired: boolean;
  needsAnchor: boolean;
  guidance: string;
  verifyLocally: true;
  disclaimer: string;
}
export interface ComplianceItemView {
  id: number;
  templateKey: string | null;
  title: string;
  category: ComplianceCategory;
  itemType: ComplianceItemType;
  recurrence: Recurrence;
  anchorDate: string | null;
  relativeMonths: number | null;
  relativeDays: number | null;
  leadDays: number;
  reminderDays: number[];
  evidenceRequired: boolean;
  owner: Person | null;
  backup: Person | null;
  guidance: string | null;
  verifyLocally: boolean;
  source: { module: string; type: string; id: number; reference: string | null } | null;
  status: ComplianceItemStatus;
  closedAt: string | null;
  nextOccurrence: { id: number; dueDate: string; status: OccurrenceStatus; periodLabel: string } | null;
  openCount: number;
  /** 23.5 addition: true for a custom item (no template, no source) that is not CLOSED (`POST …/close`). */
  canClose: boolean;
  createdAt: string;
  version: number;
}
export interface OccurrenceView {
  id: number;
  itemId: number;
  itemTitle: string;
  itemType: ComplianceItemType;
  category: ComplianceCategory;
  dueDate: string;
  periodLabel: string;
  status: OccurrenceStatus;
  daysLeft: number;
  completedOn: string | null;
  completedBy: Person | null;
  completionNote: string | null;
  certificateNo: string | null;
  validUntil: string | null;
  evidenceDocumentId: number | null;
  notApplicableReason: string | null;
  closedBySource: boolean;
  escalationLevel: number;
  owner: Person | null;
  /** 23.5 addition: the item needs evidence files to complete (`422 EVIDENCE_REQUIRED`). */
  evidenceRequired: boolean;
  canComplete: boolean;
  createdAt: string;
  version: number;
}
export interface ComplianceItemDetail extends ComplianceItemView {
  occurrences: OccurrenceView[];
}
export interface ComplianceSummary {
  upcoming: number;
  due: number;
  overdue: number;
  completedLast365: number;
  score: number | null;
  scoreBreakdown: { eligible: number; onTime: number; late: number } | null;
  nextDue: OccurrenceView[];
}
