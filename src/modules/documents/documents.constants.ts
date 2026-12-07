/**
 * Module 23 (documents, registers and compliance) names: permissions, entitlements, settings, enums, limits, jobs, audit actions, realtime
 * events, notification keys, error codes and seeded data. Parts may APPEND in their own marked block; never rename a name here.
 */

export const DOCUMENTS_QUEUE = 'documents';
/** Two-digit module number (`registerTemplates`). */
export const MODULE_NO = '23';

// ------------------------------------------------------------------ permissions (section 2; all exist in ROLES_AND_PERMISSIONS.md)
export const PERM = {
  documentsView: 'documents.documents.view',
  documentsCreate: 'documents.documents.create',
  documentsEdit: 'documents.documents.edit',
  documentsDelete: 'documents.documents.delete',
  registersView: 'documents.registers.view',
  registersEdit: 'documents.registers.edit',
  registersExport: 'documents.registers.export',
  complianceView: 'documents.compliance.view',
  complianceCreate: 'documents.compliance.create',
  complianceEdit: 'documents.compliance.edit',
  rulesView: 'documents.rules.view',
  rulesCreate: 'documents.rules.create',
  rulesEdit: 'documents.rules.edit',
  rulesApprove: 'documents.rules.approve',
  certificatesView: 'documents.certificates.view',
  certificatesCreate: 'documents.certificates.create',
  certificatesApprove: 'documents.certificates.approve',
  residentView: 'resident.documents.view',
  residentCreate: 'resident.documents.create',
  /** Module 09: unmasked nominee mobiles (BR-23-45). */
  contactsView: 'residents.contacts.view',
} as const;

// ------------------------------------------------------------------ entitlements (2.1; module 04 catalogue)
export const ENT = {
  folderRepository: 'documents.folder_repository',
  versions: 'documents.versions',
  tagsAndMetadata: 'documents.tags_and_metadata',
  search: 'documents.search',
  expiryTracking: 'documents.expiry_tracking',
  complianceTemplates: 'documents.compliance_templates',
  complianceCalendar: 'documents.compliance_calendar',
  escalations: 'documents.escalations',
  certificateDesk: 'documents.certificate_desk',
  certificateTemplates: 'documents.certificate_templates',
  qrVerification: 'documents.qr_verification',
  autoDuesCheck: 'documents.auto_dues_check',
  bylawsLibrary: 'documents.bylaws_library',
  healthScore: 'documents.compliance_health_score',
  handoverPack: 'documents.handover_pack',
  textSearch: 'documents.document_text_search',
  bulkCertificates: 'documents.bulk_certificate_generation',
  digitalShareCertificates: 'documents.digital_share_certificates',
  auditPack: 'documents.audit_compliance_pack',
  statutoryRegisters: 'documents.statutory_registers',
  ruleBook: 'documents.rule_book_and_fines',
} as const;
export type DocumentsEntitlement = (typeof ENT)[keyof typeof ENT];

// ------------------------------------------------------------------ settings (2.2; module 08 namespaces documents, certificates, registers, rules, compliance)
export const SETTING = {
  expiryReminderDays: 'documents.expiryReminderDays',
  quotaWarnPercent: 'documents.quotaWarnPercent',
  certificatesConfig: 'certificates.config',
  feePayWithinDays: 'certificates.feePayWithinDays',
  sharesPerUnit: 'registers.sharesPerUnit',
  shareFaceValuePaise: 'registers.shareFaceValuePaise',
  formLabelMembers: 'registers.formLabelMembers',
  formLabelShares: 'registers.formLabelShares',
  repeatWindowDays: 'rules.repeatWindowDays',
  requireNoticeBeforeFine: 'rules.requireNoticeBeforeFine',
  noticeResponseDays: 'rules.noticeResponseDays',
  appealDays: 'rules.appealDays',
  fineDueDays: 'rules.fineDueDays',
  escalateAtOffence: 'rules.escalateAtOffence',
  escalateSecretaryDays: 'compliance.escalateSecretaryDays',
  escalateChairmanDays: 'compliance.escalateChairmanDays',
} as const;

// ------------------------------------------------------------------ library enums (7.1–7.3, 8.2)
export const ACCESS_MODES = ['COMMITTEE_ONLY', 'ROLES', 'ALL_MEMBERS', 'OWNERS_ONLY'] as const;
export type AccessMode = (typeof ACCESS_MODES)[number];
/** BR-23-2: role keys that see `COMMITTEE_ONLY` folders. */
export const COMMITTEE_ROLE_KEYS = [
  'chairman',
  'secretary',
  'treasurer',
  'committee_member',
  'society_admin',
  'auditor',
] as const;
/** BR-23-2: see and manage every folder whatever its mode. */
export const ALWAYS_MANAGE_ROLE_KEYS = ['chairman', 'secretary'] as const;
export const SYSTEM_FOLDER_KEYS = [
  'BYLAWS',
  'MEETINGS',
  'MINUTES_GENERAL',
  'MINUTES_COMMITTEE',
  'FINANCE',
  'AUDIT_REPORTS',
  'INSURANCE',
  'CONTRACTS',
  'LICENCES',
  'NOTICES',
  'COMPLIANCE',
  'GENERAL',
] as const;
export type SystemFolderKey = (typeof SYSTEM_FOLDER_KEYS)[number];
export const DOCUMENT_CATEGORIES = [
  'BYLAWS',
  'POLICY',
  'MINUTES',
  'AUDIT_REPORT',
  'FINANCIAL',
  'INSURANCE',
  'AMC',
  'LICENCE',
  'CONTRACT',
  'NOTICE',
  'CERTIFICATE',
  'REGISTER',
  'OTHER',
] as const;
export type DocumentCategory = (typeof DOCUMENT_CATEGORIES)[number];
export const CATEGORY_LABEL: Record<DocumentCategory, string> = {
  BYLAWS: 'Bye-laws',
  POLICY: 'Policy',
  MINUTES: 'Minutes',
  AUDIT_REPORT: 'Audit report',
  FINANCIAL: 'Financial',
  INSURANCE: 'Insurance',
  AMC: 'AMC',
  LICENCE: 'Licence',
  CONTRACT: 'Contract',
  NOTICE: 'Notice',
  CERTIFICATE: 'Certificate',
  REGISTER: 'Register',
  OTHER: 'Other',
};
export const DOCUMENT_STATUSES = ['ACTIVE', 'ARCHIVED', 'PURGED'] as const;
export type DocumentStatus = (typeof DOCUMENT_STATUSES)[number];
export const RETENTION_CLASSES = ['PERMANENT', 'YEARS_8', 'YEARS_3', 'NONE'] as const;
export type RetentionClass = (typeof RETENTION_CLASSES)[number];
/** BR-23-10: retention class by category. */
export const CATEGORY_RETENTION: Record<DocumentCategory, RetentionClass> = {
  BYLAWS: 'PERMANENT',
  MINUTES: 'PERMANENT',
  REGISTER: 'PERMANENT',
  CERTIFICATE: 'PERMANENT',
  AUDIT_REPORT: 'PERMANENT',
  POLICY: 'PERMANENT',
  FINANCIAL: 'YEARS_8',
  INSURANCE: 'YEARS_8',
  AMC: 'YEARS_8',
  LICENCE: 'YEARS_8',
  CONTRACT: 'YEARS_8',
  NOTICE: 'YEARS_3',
  OTHER: 'NONE',
};
/** BR-23-5: categories that need a financial year; categories that need validity dates when `documents.expiry_tracking` is on. */
export const FY_REQUIRED_CATEGORIES: readonly DocumentCategory[] = ['FINANCIAL', 'AUDIT_REPORT'];
export const VALIDITY_REQUIRED_CATEGORIES: readonly DocumentCategory[] = ['INSURANCE', 'LICENCE'];
export const VIEWER_CLASSES = ['STAFF', 'RESIDENT'] as const;
export type ViewerClass = (typeof VIEWER_CLASSES)[number];
export const PACK_KINDS = ['HANDOVER', 'AUDIT'] as const;
export type PackKind = (typeof PACK_KINDS)[number];
/** BR-23-16: categories of an AUDIT pack (plus the compliance evidence of the years). */
export const AUDIT_PACK_CATEGORIES: readonly DocumentCategory[] = [
  'FINANCIAL',
  'AUDIT_REPORT',
  'INSURANCE',
  'LICENCE',
  'REGISTER',
];
export const DOCUMENT_JOB_KINDS = ['HANDOVER_PACK', 'AUDIT_PACK', 'REGISTER_EXPORT'] as const;
export type DocumentJobKind = (typeof DOCUMENT_JOB_KINDS)[number];
export const DOCUMENT_JOB_STATUSES = ['QUEUED', 'RUNNING', 'READY', 'FAILED'] as const;
export type DocumentJobStatus = (typeof DOCUMENT_JOB_STATUSES)[number];

// ------------------------------------------------------------------ certificates (7.12, 7.14)
export const CERTIFICATE_TYPES = [
  'NOC_SALE',
  'NOC_RENT',
  'NOC_LOAN',
  'ADDRESS_PROOF',
  'NO_DUES',
  'MEMBERSHIP',
  'SHARE_DUPLICATE',
] as const;
export type CertificateType = (typeof CERTIFICATE_TYPES)[number];
export const CERTIFICATE_TYPE_LABEL: Record<CertificateType, string> = {
  NOC_SALE: 'No Objection Certificate (Sale)',
  NOC_RENT: 'No Objection Certificate (Leave and licence)',
  NOC_LOAN: 'No Objection Certificate (Loan)',
  ADDRESS_PROOF: 'Address Proof Certificate',
  NO_DUES: 'No Dues Certificate',
  MEMBERSHIP: 'Membership Certificate',
  SHARE_DUPLICATE: 'Duplicate share certificate',
};
/** BR-23-17: owner-only types (`requesters` must stay OWNER). */
export const OWNER_ONLY_CERTIFICATE_TYPES: readonly CertificateType[] = [
  'MEMBERSHIP',
  'SHARE_DUPLICATE',
  'NOC_SALE',
  'NOC_LOAN',
  'NOC_RENT',
];
/** BR-23-17: types that need an ACTIVE member register entry. */
export const MEMBER_ENTRY_CERTIFICATE_TYPES: readonly CertificateType[] = ['MEMBERSHIP', 'SHARE_DUPLICATE'];
/** BR-23-31: types allowed in bulk. */
export const BULK_CERTIFICATE_TYPES = ['NO_DUES', 'MEMBERSHIP', 'ADDRESS_PROOF'] as const;
export const DUES_POLICIES = ['REQUIRE_CLEAR', 'MENTION', 'IGNORE'] as const;
export type DuesPolicy = (typeof DUES_POLICIES)[number];
/** Readable dues policy (approval facts). */
export const DUES_POLICY_LABEL: Record<DuesPolicy, string> = {
  REQUIRE_CLEAR: 'Dues must be clear',
  MENTION: 'Dues shown on the certificate',
  IGNORE: 'Dues not checked',
};
export const REQUESTERS = ['OWNER', 'OWNER_OR_TENANT'] as const;
export type Requesters = (typeof REQUESTERS)[number];
export const REQUESTER_ROLES = ['OWNER', 'TENANT'] as const;
export type RequesterRole = (typeof REQUESTER_ROLES)[number];
export const RAISED_BY = ['RESIDENT', 'ADMIN'] as const;
export type RaisedBy = (typeof RAISED_BY)[number];
export const CERTIFICATE_REQUEST_STATUSES = [
  'AWAITING_FEE',
  'PENDING_APPROVAL',
  'APPROVED',
  'ISSUED',
  'REJECTED',
  'CANCELLED',
  'EXPIRED',
  'REVOKED',
] as const;
export type CertificateRequestStatus = (typeof CERTIFICATE_REQUEST_STATUSES)[number];
export const OPEN_REQUEST_STATUSES: readonly CertificateRequestStatus[] = [
  'AWAITING_FEE',
  'PENDING_APPROVAL',
];
export const PDF_STATUSES = ['NOT_APPLICABLE', 'PENDING', 'READY', 'FAILED'] as const;
export type PdfStatus = (typeof PDF_STATUSES)[number];
export interface CertificateTypeConfig {
  enabled: boolean;
  feePaise: number;
  duesPolicy: DuesPolicy;
  requesters: Requesters;
  validityDays: number | null;
}
/** 7.14 default of setting `certificates.config`. */
export const DEFAULT_CERTIFICATE_CONFIG: Record<CertificateType, CertificateTypeConfig> = {
  NOC_SALE: {
    enabled: true,
    feePaise: 0,
    duesPolicy: 'REQUIRE_CLEAR',
    requesters: 'OWNER',
    validityDays: 90,
  },
  NOC_RENT: { enabled: true, feePaise: 0, duesPolicy: 'MENTION', requesters: 'OWNER', validityDays: 90 },
  NOC_LOAN: {
    enabled: true,
    feePaise: 0,
    duesPolicy: 'REQUIRE_CLEAR',
    requesters: 'OWNER',
    validityDays: 90,
  },
  ADDRESS_PROOF: {
    enabled: true,
    feePaise: 0,
    duesPolicy: 'IGNORE',
    requesters: 'OWNER_OR_TENANT',
    validityDays: 180,
  },
  NO_DUES: { enabled: true, feePaise: 0, duesPolicy: 'REQUIRE_CLEAR', requesters: 'OWNER', validityDays: 30 },
  MEMBERSHIP: { enabled: true, feePaise: 0, duesPolicy: 'IGNORE', requesters: 'OWNER', validityDays: null },
  SHARE_DUPLICATE: {
    enabled: true,
    feePaise: 0,
    duesPolicy: 'IGNORE',
    requesters: 'OWNER',
    validityDays: null,
  },
};
/** 7.14: template version of this edition. */
export const CERTIFICATE_TEMPLATE_VERSION = 1;
/** BR-23-24: QR target path on the resident app (`/verify/<code>`, public FE page); the origin comes from `documents.shared.verifyUrl()`. */
export const VERIFY_PATH = '/verify/';

// ------------------------------------------------------------------ registers (7.4–7.6)
export const MEMBER_CLASSES = ['ORDINARY', 'JOINT', 'NOMINAL'] as const;
export type MemberClass = (typeof MEMBER_CLASSES)[number];
export const MEMBER_ENTRY_STATUSES = ['ACTIVE', 'CEASED'] as const;
export type MemberEntryStatus = (typeof MEMBER_ENTRY_STATUSES)[number];
export const CESSATION_REASONS = [
  'SOLD',
  'TRANSFERRED',
  'DECEASED',
  'RESIGNED',
  'EXPELLED',
  'DISQUALIFIED',
  'CORRECTION',
  'OTHER',
] as const;
export type CessationReason = (typeof CESSATION_REASONS)[number];
export const MEMBER_ENTRY_SOURCES = ['MANUAL', 'IMPORT', 'TRANSFER'] as const;
export type MemberEntrySource = (typeof MEMBER_ENTRY_SOURCES)[number];
export const SHARE_CERTIFICATE_TYPES = ['ORIGINAL', 'DUPLICATE', 'TRANSFER'] as const;
export type ShareCertificateType = (typeof SHARE_CERTIFICATE_TYPES)[number];
export const SHARE_CERTIFICATE_STATUSES = [
  'DRAFT',
  'PENDING_APPROVAL',
  'ISSUED',
  'TRANSFERRED',
  'SUPERSEDED',
  'CANCELLED',
] as const;
export type ShareCertificateStatus = (typeof SHARE_CERTIFICATE_STATUSES)[number];
/** `uq_sc_live_unit`: statuses of a live certificate. */
export const LIVE_SHARE_STATUSES: readonly ShareCertificateStatus[] = ['DRAFT', 'PENDING_APPROVAL', 'ISSUED'];
export const DUPLICATE_REASONS = ['LOST', 'DAMAGED', 'DEFACED'] as const;
export type DuplicateReason = (typeof DUPLICATE_REASONS)[number];
export const SHARE_ACTIONS = ['ISSUE', 'DUPLICATE', 'CANCEL'] as const;
export type ShareAction = (typeof SHARE_ACTIONS)[number];
export interface ShareHolder {
  registerEntryId: number;
  residentId: number;
  name: string;
  memberClass: MemberClass;
}
export const NOMINEE_RELATIONSHIPS = [
  'SPOUSE',
  'SON',
  'DAUGHTER',
  'FATHER',
  'MOTHER',
  'BROTHER',
  'SISTER',
  'OTHER',
] as const;
export type NomineeRelationship = (typeof NOMINEE_RELATIONSHIPS)[number];
export const NOMINATION_STATUSES = ['ACTIVE', 'SUPERSEDED', 'REVOKED', 'EFFECTED'] as const;
export type NominationStatus = (typeof NOMINATION_STATUSES)[number];
export const REGISTER_KINDS = ['MEMBERS', 'SHARES', 'NOMINATIONS'] as const;
export type RegisterKind = (typeof REGISTER_KINDS)[number];
export const EXPORT_FORMATS = ['CSV', 'XLSX', 'PDF'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];
/** BR-23-41: cessation reason by module 09 transfer type. */
export const TRANSFER_CESSATION: Record<string, CessationReason> = {
  SALE: 'SOLD',
  INHERITANCE: 'DECEASED',
  NOMINATION: 'DECEASED',
  GIFT: 'TRANSFERRED',
  COURT_ORDER: 'TRANSFERRED',
  FAMILY_SETTLEMENT: 'TRANSFERRED',
};

// ------------------------------------------------------------------ rule book and violations (7.10, 7.11)
export const RULE_CATEGORIES = [
  'NOISE',
  'PARKING',
  'PETS',
  'WASTE',
  'COMMON_AREAS',
  'RENOVATION',
  'SAFETY',
  'GENERAL',
] as const;
export type RuleCategory = (typeof RULE_CATEGORIES)[number];
export const RULE_STATUSES = ['DRAFT', 'PUBLISHED', 'SUPERSEDED', 'RETIRED'] as const;
export type RuleStatus = (typeof RULE_STATUSES)[number];
export interface EscalationStep {
  offenceNo: number;
  multiplierPercent: number;
}
export const VIOLATION_SOURCES = ['ADMIN', 'SYSTEM'] as const;
export type ViolationSource = (typeof VIOLATION_SOURCES)[number];
export const VIOLATION_STATUSES = [
  'REPORTED',
  'NOTICE_SENT',
  'HEARING_SCHEDULED',
  'WARNED',
  'FINED',
  'APPEAL_PENDING',
  'WAIVED',
  'DISMISSED',
  'CLOSED',
] as const;
export type ViolationStatus = (typeof VIOLATION_STATUSES)[number];
export const OPEN_VIOLATION_STATUSES: readonly ViolationStatus[] = [
  'REPORTED',
  'NOTICE_SENT',
  'HEARING_SCHEDULED',
];
/** BR-23-55: statuses that count as an earlier offence. */
export const COUNTED_VIOLATION_STATUSES: readonly ViolationStatus[] = ['WARNED', 'FINED', 'CLOSED'];
export const VIOLATION_DECISIONS = ['WARN', 'FINE', 'DISMISS'] as const;
export type ViolationDecision = (typeof VIOLATION_DECISIONS)[number];
export const APPEAL_OUTCOMES = ['REJECTED', 'ALLOWED'] as const;
export type AppealOutcome = (typeof APPEAL_OUTCOMES)[number];

// ------------------------------------------------------------------ compliance (7.7–7.9)
export const COMPLIANCE_CATEGORIES = ['LEGAL', 'FINANCIAL', 'SAFETY', 'INSURANCE', 'OPERATIONS'] as const;
export type ComplianceCategory = (typeof COMPLIANCE_CATEGORIES)[number];
export const COMPLIANCE_ITEM_TYPES = [
  'AGM',
  'STATUTORY_AUDIT',
  'ANNUAL_RETURN',
  'INCOME_TAX_RETURN',
  'INSURANCE_RENEWAL',
  'FIRE_NOC',
  'LIFT_LICENCE',
  'PRESSURE_VESSEL',
  'ELECTRICAL_INSPECTION',
  'POLLUTION_CONSENT',
  'WATER_TANK_CLEANING',
  'PEST_CONTROL',
  'AMC_RENEWAL',
  'COMMITTEE_ELECTION',
  'OTHER',
] as const;
export type ComplianceItemType = (typeof COMPLIANCE_ITEM_TYPES)[number];
/** 7.8: category of the item and category of its evidence document. */
export const ITEM_TYPE_META: Record<
  ComplianceItemType,
  { category: ComplianceCategory; evidenceCategory: DocumentCategory }
> = {
  AGM: { category: 'LEGAL', evidenceCategory: 'MINUTES' },
  STATUTORY_AUDIT: { category: 'FINANCIAL', evidenceCategory: 'AUDIT_REPORT' },
  ANNUAL_RETURN: { category: 'FINANCIAL', evidenceCategory: 'AUDIT_REPORT' },
  INCOME_TAX_RETURN: { category: 'FINANCIAL', evidenceCategory: 'AUDIT_REPORT' },
  INSURANCE_RENEWAL: { category: 'INSURANCE', evidenceCategory: 'INSURANCE' },
  FIRE_NOC: { category: 'SAFETY', evidenceCategory: 'LICENCE' },
  LIFT_LICENCE: { category: 'SAFETY', evidenceCategory: 'LICENCE' },
  PRESSURE_VESSEL: { category: 'SAFETY', evidenceCategory: 'LICENCE' },
  ELECTRICAL_INSPECTION: { category: 'SAFETY', evidenceCategory: 'LICENCE' },
  POLLUTION_CONSENT: { category: 'SAFETY', evidenceCategory: 'LICENCE' },
  WATER_TANK_CLEANING: { category: 'OPERATIONS', evidenceCategory: 'OTHER' },
  PEST_CONTROL: { category: 'OPERATIONS', evidenceCategory: 'OTHER' },
  AMC_RENEWAL: { category: 'OPERATIONS', evidenceCategory: 'AMC' },
  COMMITTEE_ELECTION: { category: 'LEGAL', evidenceCategory: 'MINUTES' },
  OTHER: { category: 'OPERATIONS', evidenceCategory: 'OTHER' },
};
export const RECURRENCES = [
  'ONE_TIME',
  'MONTHLY',
  'QUARTERLY',
  'HALF_YEARLY',
  'YEARLY',
  'FY_END_RELATIVE',
  'SOURCE',
] as const;
export type Recurrence = (typeof RECURRENCES)[number];
/** Recurrences a person may choose (8.10: `SOURCE` is set only by ports). */
export const USER_RECURRENCES = RECURRENCES.filter(r => r !== 'SOURCE') as Exclude<Recurrence, 'SOURCE'>[];
/** BR-23-62: month step of the periodic recurrences. */
export const RECURRENCE_MONTHS: Partial<Record<Recurrence, number>> = {
  MONTHLY: 1,
  QUARTERLY: 3,
  HALF_YEARLY: 6,
  YEARLY: 12,
};
export const COMPLIANCE_ITEM_STATUSES = ['ACTIVE', 'PAUSED', 'CLOSED'] as const;
export type ComplianceItemStatus = (typeof COMPLIANCE_ITEM_STATUSES)[number];
export const OCCURRENCE_STATUSES = ['UPCOMING', 'DUE', 'OVERDUE', 'COMPLETED', 'NOT_APPLICABLE'] as const;
export type OccurrenceStatus = (typeof OCCURRENCE_STATUSES)[number];
export const OPEN_OCCURRENCE_STATUSES: readonly OccurrenceStatus[] = ['UPCOMING', 'DUE', 'OVERDUE'];
/** BR-23-61 text every template and source item carries. */
export const VERIFY_LOCALLY_TEXT =
  'Rules vary by state and building. Confirm the due date with your auditor, registrar or the licensing authority.';

// ------------------------------------------------------------------ limits (sections 5 and 8)
export const LIMITS = {
  folderDepthMax: 4,
  folderNameMax: 100,
  folderDescriptionMax: 300,
  folderRoleKeysMax: 10,
  titleMin: 2,
  titleMax: 200,
  descriptionMax: 1000,
  tagsMax: 10,
  tagPattern: /^[a-z0-9][a-z0-9 _-]{0,29}$/,
  documentNoMax: 60,
  changeNoteMax: 300,
  versionsMax: 50,
  archiveReasonMin: 5,
  reasonMax: 300,
  holdReasonMin: 10,
  searchMin: 2,
  searchMax: 100,
  validityYearsAhead: 30,
  validityFloor: '2000-01-01',
  downloadUrlMinutes: 5,
  packFinancialYearsMax: 5,
  packExpiryDays: 7,
  listLimitMax: 100,
  certificateDetailsBytes: 4096,
  certificateRequestsPerDay: 10,
  bulkUnitsMax: 200,
  verifyPerMinute: 30,
  verifyCodeLength: 16,
  importRowsMax: 200,
  registerExportsPerHour: 10,
  sharesMax: 1000,
  faceValueMinPaise: 100,
  faceValueMaxPaise: 10_000_000,
  holdersMax: 6,
  nomineesMax: 3,
  ruleBodyMin: 10,
  ruleBodyMax: 20_000,
  fineMaxPaise: 1_000_000,
  fineMinPaise: 100,
  escalationOffenceMax: 20,
  violationLookbackDays: 90,
  evidenceFilesMax: 5,
  noticeResponseMaxDays: 60,
  hearingMaxDays: 60,
  publishAheadDays: 90,
  complianceGenerateBackDays: 60,
  complianceGenerateAheadMonths: 12,
  completionBackDays: 365,
  healthWindowDays: 365,
  sourceRenewalDays: 30,
  retentionNoneArchivedDays: 30,
} as const;

// ------------------------------------------------------------------ module 01 additions (2.4)
export const FILE_PURPOSE = {
  document: 'DOCUMENT',
  certificatePdf: 'CERTIFICATE_PDF',
  ruleEvidence: 'RULE_EVIDENCE',
  exportFile: 'EXPORT_FILE',
} as const;
export type DocumentsFilePurpose = (typeof FILE_PURPOSE)[keyof typeof FILE_PURPOSE];
export const FILE_RULES = {
  DOCUMENT: { types: null, maxBytes: 50 * 1024 * 1024 },
  CERTIFICATE_PDF: { types: ['application/pdf'], maxBytes: 5 * 1024 * 1024 },
  RULE_EVIDENCE: {
    types: ['image/jpeg', 'image/png', 'image/webp', 'application/pdf', 'video/mp4'],
    maxBytes: 25 * 1024 * 1024,
  },
} as const;
/** Number series (already in `number_sequences`: CRT, SHR). */
export const SERIES = { certificate: 'CERTIFICATE', shareCertificate: 'SHARE_CERTIFICATE' } as const;
/** Module 11 charge heads (already seeded). */
export const CHARGE_HEAD = { certificateFee: 'CERTIFICATE_FEE', fine: 'FINE' } as const;
/** Module 14 approval types (already catalogued, owner module 23). */
export const APPROVAL_TYPE = {
  certificate: 'CERTIFICATE_REQUEST',
  shareAction: 'SHARE_CERTIFICATE_ACTION',
  fineWaiver: 'FINE_WAIVER',
} as const;
/** Audit / file-link / invoice ref entity types. */
export const ENTITY = {
  folder: 'document_folder',
  document: 'document',
  documentVersion: 'document_version',
  pack: 'document_pack',
  certificateRequest: 'certificate_request',
  memberEntry: 'member_register_entry',
  shareCertificate: 'share_certificate',
  nomination: 'nomination',
  registerExport: 'register_export',
  rule: 'society_rule',
  violation: 'rule_violation',
  complianceItem: 'compliance_item',
  occurrence: 'compliance_occurrence',
} as const;
/** Module 16 system notice of a published rule (BR-23-47). */
export const NOTICE = {
  sourceModule: 'rules',
  sourceRefType: 'society_rule',
  category: 'GOVERNANCE',
} as const;

// ------------------------------------------------------------------ jobs (9.1, queue `documents`; README D10)
export const JOBS = {
  expirySweep: 'documents:expiry-sweep',
  storageCheck: 'documents:storage-check',
  retentionSweep: 'documents:retention-sweep',
  extractText: 'documents:extract-text',
  buildPack: 'documents:build-pack',
  exportRegister: 'documents:export-register',
  feeSync: 'certificates:fee-sync',
  renderPdf: 'certificates:render-pdf',
  syncFines: 'rules:sync-fines',
  complianceGenerate: 'compliance:generate',
  complianceSweep: 'compliance:status-sweep',
} as const;
export type DocumentsJob = (typeof JOBS)[keyof typeof JOBS];
/** On-demand jobs (one society, from `data.societyId`). */
export const ON_DEMAND_JOBS: readonly DocumentsJob[] = [
  JOBS.extractText,
  JOBS.buildPack,
  JOBS.exportRegister,
  JOBS.renderPdf,
];
/** 9.1: a society whose plan lacks the key is skipped (read mode). */
export const JOB_FEATURE: Record<DocumentsJob, DocumentsEntitlement | null> = {
  'documents:expiry-sweep': ENT.expiryTracking,
  'documents:storage-check': ENT.folderRepository,
  'documents:retention-sweep': null,
  'documents:extract-text': ENT.textSearch,
  'documents:build-pack': null,
  'documents:export-register': ENT.statutoryRegisters,
  'certificates:fee-sync': ENT.certificateDesk,
  'certificates:render-pdf': null,
  'rules:sync-fines': ENT.ruleBook,
  'compliance:generate': ENT.complianceCalendar,
  'compliance:status-sweep': ENT.complianceCalendar,
};
export const JOB_SCHEDULE = {
  'documents:expiry-sweep': { dailyAtIst: '08:00' },
  'documents:storage-check': { dailyAtIst: '06:00' },
  'documents:retention-sweep': { dailyAtIst: '02:40' },
  'certificates:fee-sync': { everyMs: 5 * 60_000 },
  'rules:sync-fines': { dailyAtIst: '04:00' },
  'compliance:generate': { dailyAtIst: '03:30' },
  'compliance:status-sweep': { dailyAtIst: '07:00' },
} as const;
/** jobId builders of the on-demand jobs (9.1 idempotency). */
export const JOB_ID = {
  pack: (packId: number) => `pack:${packId}`,
  registerExport: (exportId: number) => `regexport:${exportId}`,
  certificatePdf: (requestId: number) => `crtpdf:${requestId}`,
  sharePdf: (shareCertificateId: number) => `shrpdf:${shareCertificateId}`,
  extractText: (versionId: number) => `extract:${versionId}`,
} as const;

// ------------------------------------------------------------------ audit actions (9.3)
export const AUDIT = {
  folderCreated: 'documents.folder.created',
  folderUpdated: 'documents.folder.updated',
  folderDeleted: 'documents.folder.deleted',
  folderHoldSet: 'documents.folder.hold_set',
  folderHoldReleased: 'documents.folder.hold_released',
  documentCreated: 'documents.document.created',
  documentUpdated: 'documents.document.updated',
  documentVersionAdded: 'documents.document.version_added',
  documentVersionRestored: 'documents.document.version_restored',
  documentArchived: 'documents.document.archived',
  documentUnarchived: 'documents.document.unarchived',
  documentDownloaded: 'documents.document.downloaded',
  documentPurged: 'documents.document.purged',
  documentHoldSet: 'documents.document.hold_set',
  documentHoldReleased: 'documents.document.hold_released',
  packRequested: 'documents.pack.requested',
  certificateCreated: 'documents.certificate_request.created',
  certificateCancelled: 'documents.certificate_request.cancelled',
  certificateFeeWaived: 'documents.certificate_request.fee_waived',
  certificateApproved: 'documents.certificate_request.approved',
  certificateIssued: 'documents.certificate_request.issued',
  certificateRejected: 'documents.certificate_request.rejected',
  certificateRevoked: 'documents.certificate_request.revoked',
  certificateExpired: 'documents.certificate_request.expired',
  certificatePdfFailed: 'documents.certificate_request.pdf_failed',
  certificatePdfRegenerated: 'documents.certificate_request.pdf_regenerated',
  certificateDownloaded: 'documents.certificate_request.downloaded',
  registerAdmitted: 'documents.register.admitted',
  registerUpdated: 'documents.register.updated',
  registerCeased: 'documents.register.ceased',
  registerImported: 'documents.register.imported',
  registerExported: 'documents.register.exported',
  shareCreated: 'documents.share_certificate.created',
  shareUpdated: 'documents.share_certificate.updated',
  shareSubmitted: 'documents.share_certificate.submitted',
  shareIssued: 'documents.share_certificate.issued',
  shareDuplicated: 'documents.share_certificate.duplicated',
  shareCancelled: 'documents.share_certificate.cancelled',
  shareDiscarded: 'documents.share_certificate.discarded',
  shareTransferred: 'documents.share_certificate.transferred',
  nominationRecorded: 'documents.nomination.recorded',
  nominationRevoked: 'documents.nomination.revoked',
  nominationEffected: 'documents.nomination.effected',
  ruleCreated: 'documents.rule.created',
  ruleUpdated: 'documents.rule.updated',
  ruleDeleted: 'documents.rule.deleted',
  rulePublished: 'documents.rule.published',
  ruleRetired: 'documents.rule.retired',
  violationCreated: 'documents.violation.created',
  violationUpdated: 'documents.violation.updated',
  violationNoticed: 'documents.violation.noticed',
  violationResponded: 'documents.violation.responded',
  violationHearingScheduled: 'documents.violation.hearing_scheduled',
  violationWarned: 'documents.violation.warned',
  violationFined: 'documents.violation.fined',
  violationDismissed: 'documents.violation.dismissed',
  violationAppealed: 'documents.violation.appealed',
  violationAppealDecided: 'documents.violation.appeal_decided',
  violationWaived: 'documents.violation.waived',
  violationClosed: 'documents.violation.closed',
  complianceItemCreated: 'documents.compliance_item.created',
  complianceItemUpdated: 'documents.compliance_item.updated',
  complianceItemPaused: 'documents.compliance_item.paused',
  complianceItemResumed: 'documents.compliance_item.resumed',
  complianceItemClosed: 'documents.compliance_item.closed',
  occurrenceCompleted: 'documents.compliance_occurrence.completed',
  occurrenceNotApplicable: 'documents.compliance_occurrence.not_applicable',
  occurrenceEscalated: 'documents.compliance_occurrence.escalated',
} as const;

// ------------------------------------------------------------------ realtime (9.4; ids and states only)
export const ROOM = {
  user: (id: number) => `user:${id}`,
  unit: (id: number) => `unit:${id}`,
  societyAdmin: (societyId: number) => `society:${societyId}:admin`,
} as const;
export const RT = {
  certificateChanged: 'documents.certificate.changed',
  violationChanged: 'documents.violation.changed',
  complianceChanged: 'documents.compliance.changed',
  approvalsChanged: 'documents.approvals.changed',
} as const;

// ------------------------------------------------------------------ notifications (section 10; README D9)
export const NOTIFY = {
  certificateFeeDue: 'certificates.fee_due',
  certificatePendingApproval: 'certificates.pending_approval',
  certificateIssued: 'certificates.issued',
  certificateRejected: 'certificates.rejected',
  certificateRevoked: 'certificates.revoked',
  certificateExpired: 'certificates.expired',
  certificatePdfFailed: 'certificates.pdf_failed',
  documentExpiring: 'documents.expiring',
  documentExpired: 'documents.expired',
  quotaWarning: 'documents.quota_warning',
  packReady: 'documents.pack_ready',
  registerExportReady: 'registers.export_ready',
  memberAdmitted: 'registers.member_admitted',
  transferPendingCertificate: 'registers.transfer_pending_certificate',
  nominationReview: 'registers.nomination_review',
  rulePublished: 'rules.published',
  showCauseNotice: 'rules.show_cause_notice',
  hearingScheduled: 'rules.hearing_scheduled',
  responseReceived: 'rules.response_received',
  responseOverdue: 'rules.response_overdue',
  warningIssued: 'rules.warning_issued',
  fineLevied: 'rules.fine_levied',
  appealReceived: 'rules.appeal_received',
  appealDecided: 'rules.appeal_decided',
  fineWaived: 'rules.fine_waived',
  repeatOffenderAlert: 'rules.repeat_offender_alert',
  complianceDueSoon: 'compliance.due_soon',
  complianceOverdue: 'compliance.overdue',
  complianceEscalated: 'compliance.escalated',
  complianceCompleted: 'compliance.completed',
} as const;
export type DocumentsTemplateKey = (typeof NOTIFY)[keyof typeof NOTIFY];

// ------------------------------------------------------------------ error codes (section 12 + pass-through codes)
export const ERR = {
  notImplemented: 'NOT_IMPLEMENTED',
  notFound: 'NOT_FOUND',
  validationFailed: 'VALIDATION_FAILED',
  staleVersion: 'STALE_VERSION',
  invalidState: 'INVALID_STATE',
  reauthRequired: 'REAUTH_REQUIRED',
  rateLimited: 'RATE_LIMITED',
  featureNotInPlan: 'FEATURE_NOT_IN_PLAN',
  makerChecker: 'MAKER_CHECKER_VIOLATION',
  folderNotFound: 'FOLDER_NOT_FOUND',
  documentNotFound: 'DOCUMENT_NOT_FOUND',
  certificateNotFound: 'CERTIFICATE_NOT_FOUND',
  ruleNotFound: 'RULE_NOT_FOUND',
  folderNameExists: 'FOLDER_NAME_EXISTS',
  folderNotEmpty: 'FOLDER_NOT_EMPTY',
  folderSystemProtected: 'FOLDER_SYSTEM_PROTECTED',
  legalHoldActive: 'LEGAL_HOLD_ACTIVE',
  documentSourceManaged: 'DOCUMENT_SOURCE_MANAGED',
  packAlreadyRunning: 'PACK_ALREADY_RUNNING',
  certificateRequestOpen: 'CERTIFICATE_REQUEST_OPEN',
  ordinaryMemberExists: 'ORDINARY_MEMBER_EXISTS',
  memberAlreadyActive: 'MEMBER_ALREADY_ACTIVE',
  shareCertificateExists: 'SHARE_CERTIFICATE_EXISTS',
  duplicateAlreadyPending: 'DUPLICATE_ALREADY_PENDING',
  approvalAlreadyPending: 'APPROVAL_ALREADY_PENDING',
  ruleDraftExists: 'RULE_DRAFT_EXISTS',
  /** 23.4 (added): `POST /rules` with a key that already exists (use new-version). */
  ruleKeyExists: 'RULE_KEY_EXISTS',
  ruleSystemProtected: 'RULE_SYSTEM_PROTECTED',
  appealAlreadyFiled: 'APPEAL_ALREADY_FILED',
  waiverPending: 'WAIVER_PENDING',
  documentPurged: 'DOCUMENT_PURGED',
  folderDepthExceeded: 'FOLDER_DEPTH_EXCEEDED',
  folderCycle: 'FOLDER_CYCLE',
  folderRolesInvalid: 'FOLDER_ROLES_INVALID',
  versionLimitReached: 'VERSION_LIMIT_REACHED',
  certificateTypeDisabled: 'CERTIFICATE_TYPE_DISABLED',
  certificateNotAllowed: 'CERTIFICATE_NOT_ALLOWED',
  memberEntryRequired: 'MEMBER_ENTRY_REQUIRED',
  certificateBlockedDues: 'CERTIFICATE_BLOCKED_DUES',
  /** Added after the browser run: waive-fee when the fee invoice already has a payment (409). */
  certificateFeePaid: 'CERTIFICATE_FEE_PAID',
  indemnityRequired: 'INDEMNITY_REQUIRED',
  memberLinkRequired: 'MEMBER_LINK_REQUIRED',
  primaryMemberRequired: 'PRIMARY_MEMBER_REQUIRED',
  importInvalid: 'IMPORT_INVALID',
  nominationTotalInvalid: 'NOMINATION_TOTAL_INVALID',
  nomineeIsMember: 'NOMINEE_IS_MEMBER',
  guardianRequired: 'GUARDIAN_REQUIRED',
  fineAmountInvalid: 'FINE_AMOUNT_INVALID',
  ruleNotFineable: 'RULE_NOT_FINEABLE',
  noticeRequired: 'NOTICE_REQUIRED',
  noticePeriodRunning: 'NOTICE_PERIOD_RUNNING',
  hearingNotHeld: 'HEARING_NOT_HELD',
  firstOffenceWarningOnly: 'FIRST_OFFENCE_WARNING_ONLY',
  hearingDateInvalid: 'HEARING_DATE_INVALID',
  appealWindowClosed: 'APPEAL_WINDOW_CLOSED',
  waiverExceedsFine: 'WAIVER_EXCEEDS_FINE',
  ownerNotEligible: 'OWNER_NOT_ELIGIBLE',
  completionDateInvalid: 'COMPLETION_DATE_INVALID',
  evidenceRequired: 'EVIDENCE_REQUIRED',
  recurrenceInvalid: 'RECURRENCE_INVALID',
  noBillTo: 'NO_BILL_TO',
  fileNotReady: 'FILE_NOT_READY',
  /** Added after the browser run: the stored bytes are gone (the development memory store does not survive a restart). */
  fileNotFound: 'FILE_NOT_FOUND',
  fileInfected: 'FILE_INFECTED',
  fileNotLinkable: 'FILE_NOT_LINKABLE',
} as const;

// ------------------------------------------------------------------ seeded data (7.15)
export interface SystemFolderSeed {
  systemKey: SystemFolderKey;
  name: string;
  parent: SystemFolderKey | null;
  accessMode: AccessMode;
  roleKeys: string[] | null;
}
export const SYSTEM_FOLDERS: readonly SystemFolderSeed[] = [
  {
    systemKey: 'BYLAWS',
    name: 'Bye-laws and policies',
    parent: null,
    accessMode: 'ALL_MEMBERS',
    roleKeys: null,
  },
  { systemKey: 'MEETINGS', name: 'Meetings', parent: null, accessMode: 'COMMITTEE_ONLY', roleKeys: null },
  {
    systemKey: 'MINUTES_GENERAL',
    name: 'General body minutes',
    parent: 'MEETINGS',
    accessMode: 'ALL_MEMBERS',
    roleKeys: null,
  },
  {
    systemKey: 'MINUTES_COMMITTEE',
    name: 'Committee minutes',
    parent: 'MEETINGS',
    accessMode: 'COMMITTEE_ONLY',
    roleKeys: null,
  },
  { systemKey: 'FINANCE', name: 'Finance', parent: null, accessMode: 'COMMITTEE_ONLY', roleKeys: null },
  {
    systemKey: 'AUDIT_REPORTS',
    name: 'Audit reports',
    parent: 'FINANCE',
    accessMode: 'ALL_MEMBERS',
    roleKeys: null,
  },
  { systemKey: 'INSURANCE', name: 'Insurance', parent: null, accessMode: 'COMMITTEE_ONLY', roleKeys: null },
  {
    systemKey: 'CONTRACTS',
    name: 'AMC and contracts',
    parent: null,
    accessMode: 'ROLES',
    roleKeys: ['chairman', 'secretary', 'treasurer', 'facility_manager'],
  },
  {
    systemKey: 'LICENCES',
    name: 'Licences and NOCs',
    parent: null,
    accessMode: 'COMMITTEE_ONLY',
    roleKeys: null,
  },
  {
    systemKey: 'NOTICES',
    name: 'Notices and circulars',
    parent: null,
    accessMode: 'ALL_MEMBERS',
    roleKeys: null,
  },
  {
    systemKey: 'COMPLIANCE',
    name: 'Compliance evidence',
    parent: null,
    accessMode: 'COMMITTEE_ONLY',
    roleKeys: null,
  },
  { systemKey: 'GENERAL', name: 'General', parent: null, accessMode: 'COMMITTEE_ONLY', roleKeys: null },
];
export interface SeededRule {
  ruleKey: string;
  title: string;
  category: RuleCategory;
  body: string;
  status: 'PUBLISHED' | 'DRAFT';
  isSystem: boolean;
  isFineable: boolean;
  defaultFinePaise: number;
  maxFinePaise: number;
  escalation: EscalationStep[] | null;
}
/** 7.15: PARKING published (system), the others drafts with starter text. */
export const SEEDED_RULES: readonly SeededRule[] = [
  {
    ruleKey: 'PARKING',
    title: 'Parking',
    category: 'PARKING',
    body: 'Park only in your allotted slot, display the sticker, keep guest vehicles in guest slots.',
    status: 'PUBLISHED',
    isSystem: true,
    isFineable: true,
    defaultFinePaise: 50_000,
    maxFinePaise: 200_000,
    escalation: [
      { offenceNo: 2, multiplierPercent: 150 },
      { offenceNo: 3, multiplierPercent: 200 },
    ],
  },
  {
    ruleKey: 'NOISE',
    title: 'Noise',
    category: 'NOISE',
    body: 'Keep music and other noise low between 10 pm and 7 am. Loud work and celebrations need the office to be told first.',
    status: 'DRAFT',
    isSystem: false,
    isFineable: true,
    defaultFinePaise: 100_000,
    maxFinePaise: 500_000,
    escalation: null,
  },
  {
    ruleKey: 'PETS',
    title: 'Pets',
    category: 'PETS',
    body: 'Keep pets on a leash in common areas, clean up after them and register them with the office.',
    status: 'DRAFT',
    isSystem: false,
    isFineable: false,
    defaultFinePaise: 0,
    maxFinePaise: 0,
    escalation: null,
  },
  {
    ruleKey: 'WASTE',
    title: 'Waste segregation',
    category: 'WASTE',
    body: 'Separate wet and dry waste and hand it over at the collection time. Do not leave bags in corridors or stairs.',
    status: 'DRAFT',
    isSystem: false,
    isFineable: false,
    defaultFinePaise: 0,
    maxFinePaise: 0,
    escalation: null,
  },
  {
    ruleKey: 'COMMON_AREAS',
    title: 'Common areas',
    category: 'COMMON_AREAS',
    body: 'Do not store personal items in lobbies, corridors, terraces or the parking. Book the clubhouse through the app.',
    status: 'DRAFT',
    isSystem: false,
    isFineable: false,
    defaultFinePaise: 0,
    maxFinePaise: 0,
    escalation: null,
  },
  {
    ruleKey: 'RENOVATION',
    title: 'Renovation',
    category: 'RENOVATION',
    body: 'Renovation needs an approved permit. Work only on working days between 10 am and 6 pm; debris goes out the same day.',
    status: 'DRAFT',
    isSystem: false,
    isFineable: false,
    defaultFinePaise: 0,
    maxFinePaise: 0,
    escalation: null,
  },
];

// ------------------------------------------------------------------ lifecycle
/** README D7: purge order (registry runs highest first): after parking (190), before communication (160). */
export const PURGE_ORDER = 170;
/** BR-23-73: statutory tables kept by the purge handler (exported at closure). */
export const STATUTORY_TABLES = ['member_register_entries', 'share_certificates', 'nominations'] as const;
