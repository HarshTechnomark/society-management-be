/**
 * Names, enums, limits and keys of module 21 (sections 2, 5, 6, 7, 9, 10 and 12). The enums are shared with the migrations' CHECKs and with Zod
 * (`z.enum(X)`); keep the lists identical (the wiring test compares them with the database).
 */
export const VENDORS_QUEUE = 'vendors';
/** Two-digit module number (`registerTemplates`). */
export const MODULE_NO = '21';

/** Section 2 permission keys (all exist in module 03's catalogue and default matrix). */
export const PERM = {
  vendorsView: 'vendors.vendors.view',
  vendorsCreate: 'vendors.vendors.create',
  vendorsEdit: 'vendors.vendors.edit',
  vendorsDelete: 'vendors.vendors.delete',
  poView: 'vendors.purchase_orders.view',
  poCreate: 'vendors.purchase_orders.create',
  poEdit: 'vendors.purchase_orders.edit',
  poApprove: 'vendors.purchase_orders.approve',
  assetsView: 'vendors.assets.view',
  assetsCreate: 'vendors.assets.create',
  assetsEdit: 'vendors.assets.edit',
  assetsDelete: 'vendors.assets.delete',
  /** Second key checked in the service (bank verify and reveal, BR-21-7, BR-21-9). */
  bankView: 'finance.bank.view',
  workTasksView: 'work.tasks.view',
  workTasksEdit: 'work.tasks.edit',
  workChecklistsView: 'work.checklists.view',
  workChecklistsEdit: 'work.checklists.edit',
  residentDuesView: 'resident.dues.view',
} as const;
export type VendorsPermission = (typeof PERM)[keyof typeof PERM];

/** Section 2 entitlement keys (module 04 catalogue "Module 21", all LIVE, Premium). */
export const ENT = {
  vendorMaster: 'procurement.vendor_master',
  gstinPan: 'procurement.gstin_and_pan_validation',
  bankDetails: 'procurement.bank_details_with_verification',
  bankMakerChecker: 'procurement.bank_change_maker_checker',
  kyc: 'procurement.kyc_documents_and_expiry',
  blacklisting: 'procurement.blacklisting',
  vendorPortal: 'procurement.vendor_portal',
  rating: 'procurement.vendor_rating_and_scorecard',
  contracts: 'procurement.amc_and_service_contracts',
  renewalReminders: 'procurement.renewal_reminders',
  sla: 'procurement.sla_tracking',
  purchaseOrders: 'procurement.purchase_and_work_orders',
  thresholdApprovals: 'procurement.threshold_based_approvals',
  comparisonSheet: 'procurement.comparison_sheet',
  receipts: 'procurement.receipt_and_completion',
  bills: 'procurement.vendor_bills_and_three_way_match',
  paymentHandoff: 'procurement.payment_handoff_to_m07',
  ticketDispatch: 'helpdesk.vendor_dispatch_from_ticket',
  assetRegister: 'assets.asset_register',
  qrTags: 'assets.qr_asset_tags',
  qrInfoPage: 'assets.asset_qr_information_page',
  warrantyAmc: 'assets.warranty_and_amc_links',
  statutory: 'assets.statutory_inspections',
  breakdown: 'assets.breakdown_and_downtime',
  lifecycleCost: 'assets.lifecycle_cost_and_replacement_planning',
  calendarPm: 'assets.calendar_pm_plans',
  meterPm: 'assets.meter_based_pm_plans',
  autoWorkOrders: 'assets.auto_work_orders_into_m09',
  checklists: 'assets.inspection_checklists_with_photo_proof',
  meters: 'assets.meter_registry_and_readings',
  meteredBillingHandoff: 'assets.metered_billing_handoff',
  residentConsumption: 'assets.resident_consumption_view',
  /** Module 11 key that also opens meters and readings (BR-21-60). */
  meteredWaterSlabs: 'billing.metered_water_slabs',
} as const;
export type VendorsEntitlement = (typeof ENT)[keyof typeof ENT];
/** BR-21-60: meter and reading routes pass with either key. */
export const METER_FEATURES = [ENT.meters, ENT.meteredWaterSlabs] as const;

/** Section 17 settings (namespace `vendors`, owned and registered by module 08; read with `vendorsSettings`). */
export const SETTING = {
  kycBlockOnExpiry: 'vendors.kycBlockOnExpiry',
  minQuotations: 'vendors.minQuotations',
  quotationsRequiredAbovePaise: 'vendors.quotationsRequiredAbovePaise',
  billVarianceTolerancePct: 'vendors.billVarianceTolerancePct',
  billVarianceToleranceMaxPaise: 'vendors.billVarianceToleranceMaxPaise',
  contractReminderDays: 'vendors.contractReminderDays',
  workOrderSignOffRequired: 'vendors.workOrderSignOffRequired',
  readingPhotoRequired: 'vendors.readingPhotoRequired',
  highConsumptionFactor: 'vendors.highConsumptionFactor',
} as const;
export type VendorsSettingKey = (typeof SETTING)[keyof typeof SETTING];
/** Module 13 setting read at bill posting (BR-21-41). */
export const GST_INPUT_CLAIMABLE_SETTING = 'finance.gstInputClaimable';

/** Entity types (audit `entityType`, files owner, approvals `entityType`). */
export const ENTITY = {
  vendor: 'vendor',
  contract: 'vendor_contract',
  purchaseOrder: 'purchase_order',
  bill: 'vendor_bill',
  asset: 'asset',
  schedule: 'maintenance_schedule',
  workOrder: 'work_order',
  meter: 'utility_meter',
  reading: 'utility_reading',
  society: 'society',
} as const;
export type VendorsEntity = (typeof ENTITY)[keyof typeof ENTITY];

/** Module 01 file purposes (section 13: four NEW purposes; imports `IMPORT_FILE`, QR sheets `EXPORT_FILE`). */
export const FILE_PURPOSE = {
  vendorDocument: 'VENDOR_DOCUMENT',
  vendorInvoice: 'VENDOR_INVOICE',
  assetMedia: 'ASSET_MEDIA',
  workPhoto: 'WORK_PHOTO',
  import: 'IMPORT_FILE',
  export: 'EXPORT_FILE',
} as const;
export type VendorsFilePurpose = (typeof FILE_PURPOSE)[keyof typeof FILE_PURPOSE];
/** Section 13 content types and sizes of the NEW purposes. */
export const FILE_RULES: Record<
  'VENDOR_DOCUMENT' | 'VENDOR_INVOICE' | 'ASSET_MEDIA' | 'WORK_PHOTO',
  { types: readonly string[]; maxBytes: number }
> = {
  VENDOR_DOCUMENT: { types: ['application/pdf', 'image/png', 'image/jpeg'], maxBytes: 10 * 1024 * 1024 },
  VENDOR_INVOICE: {
    types: ['application/pdf', 'image/png', 'image/jpeg', 'image/webp'],
    maxBytes: 10 * 1024 * 1024,
  },
  ASSET_MEDIA: {
    types: ['application/pdf', 'image/png', 'image/jpeg', 'image/webp'],
    maxBytes: 25 * 1024 * 1024,
  },
  WORK_PHOTO: { types: ['image/png', 'image/jpeg', 'image/webp', 'video/mp4'], maxBytes: 25 * 1024 * 1024 },
};

// ------------------------------------------------------------------ enums of section 7.0
export const VENDOR_CATEGORIES = [
  'LIFT',
  'PLUMBING',
  'ELECTRICAL',
  'HOUSEKEEPING',
  'SECURITY_AGENCY',
  'PEST_CONTROL',
  'GARDENING',
  'CIVIL',
  'PAINTING',
  'WATER_TANKER',
  'DG_SERVICE',
  'FIRE_SAFETY',
  'CCTV_SYSTEMS',
  'STP_WTP',
  'IT_SOFTWARE',
  'LEGAL_PROFESSIONAL',
  'AUDIT_ACCOUNTING',
  'STATIONERY',
  'OTHER',
] as const;
export type VendorCategory = (typeof VENDOR_CATEGORIES)[number];
export const ENTITY_TYPES = [
  'INDIVIDUAL',
  'HUF',
  'PROPRIETORSHIP',
  'PARTNERSHIP',
  'LLP',
  'PRIVATE_LIMITED',
  'PUBLIC_LIMITED',
  'TRUST_SOCIETY',
  'GOVERNMENT',
  'OTHER',
] as const;
export type EntityType = (typeof ENTITY_TYPES)[number];
/** 7.0 asset categories and their code prefixes (BR-21-45). */
export const ASSET_CATEGORY_PREFIX = {
  LIFT: 'LIFT',
  DG_SET: 'DG',
  PUMP: 'PUMP',
  CCTV: 'CCTV',
  FIRE_SYSTEM: 'FIRE',
  STP: 'STP',
  WTP: 'WTP',
  TRANSFORMER: 'TRF',
  SOLAR: 'SOLAR',
  ELECTRICAL_PANEL: 'PANEL',
  GYM_EQUIPMENT: 'GYM',
  INTERCOM: 'ICOM',
  ACCESS_CONTROL: 'ACS',
  BOOM_BARRIER: 'BOOM',
  WATER_TANK: 'TANK',
  HVAC: 'HVAC',
  FURNITURE: 'FURN',
  IT_EQUIPMENT: 'IT',
  OTHER: 'AST',
} as const;
export const ASSET_CATEGORIES = Object.keys(ASSET_CATEGORY_PREFIX) as (keyof typeof ASSET_CATEGORY_PREFIX)[];
export type AssetCategory = keyof typeof ASSET_CATEGORY_PREFIX;
/** 7.6 `isCritical` default 1 for these categories. */
export const CRITICAL_ASSET_CATEGORIES: readonly AssetCategory[] = [
  'LIFT',
  'DG_SET',
  'PUMP',
  'FIRE_SYSTEM',
  'TRANSFORMER',
  'STP',
];
export const PRIORITIES = ['P1', 'P2', 'P3', 'P4'] as const;
export type Priority = (typeof PRIORITIES)[number];
export const UOMS = [
  'NOS',
  'KG',
  'LTR',
  'MTR',
  'SQFT',
  'SQM',
  'HOUR',
  'DAY',
  'MONTH',
  'JOB',
  'SET',
  'BOX',
] as const;
export type Uom = (typeof UOMS)[number];

// ------------------------------------------------------------------ vendors (7.1)
export const GST_REGISTRATION_TYPES = ['REGULAR', 'COMPOSITION', 'UNREGISTERED'] as const;
export type GstRegistrationType = (typeof GST_REGISTRATION_TYPES)[number];
export const TDS_SECTIONS = ['NONE', '194C', '194J'] as const;
export type TdsSection = (typeof TDS_SECTIONS)[number];
export const VENDOR_STATUSES = ['ACTIVE', 'SUSPENDED', 'BLACKLISTED', 'INACTIVE'] as const;
export type VendorStatus = (typeof VENDOR_STATUSES)[number];
export const BANK_STATUSES = ['NONE', 'PENDING_VERIFICATION', 'VERIFIED'] as const;
export type BankStatus = (typeof BANK_STATUSES)[number];
export const PORTAL_STATUSES = ['NONE', 'ENABLED', 'REVOKED'] as const;
export type PortalStatus = (typeof PORTAL_STATUSES)[number];
/** 8.1.1 `portalMembership` (module 03 member status, INVITED while the invitation is pending). */
export const PORTAL_MEMBERSHIPS = ['INVITED', 'ACTIVE', 'SUSPENDED', 'ENDED'] as const;
export type PortalMembership = (typeof PORTAL_MEMBERSHIPS)[number];
export const KYC_DOC_TYPES = [
  'GST_CERTIFICATE',
  'PAN_COPY',
  'CANCELLED_CHEQUE',
  'TRADE_LICENCE',
  'PSARA_LICENCE',
  'LABOUR_LICENCE',
  'INSURANCE',
  'MSME_CERTIFICATE',
  'AGREEMENT',
  'OTHER',
] as const;
export type KycDocType = (typeof KYC_DOC_TYPES)[number];
export const BANK_DECISIONS = ['APPROVE', 'REJECT'] as const;
export type BankDecision = (typeof BANK_DECISIONS)[number];
/** The field role of a vendor login (module 03, BR-21-13). */
export const VENDOR_ROLE_KEY = 'vendor';

// ------------------------------------------------------------------ contracts (7.2)
export const CONTRACT_TYPES = ['AMC', 'CAMC', 'SERVICE', 'MANPOWER', 'RATE', 'OTHER'] as const;
export type ContractType = (typeof CONTRACT_TYPES)[number];
export const BILLING_CYCLES = [
  'MONTHLY',
  'QUARTERLY',
  'HALF_YEARLY',
  'ANNUAL',
  'ONE_TIME',
  'ON_CALL',
] as const;
export type BillingCycle = (typeof BILLING_CYCLES)[number];
export const CONTRACT_STATUSES = ['DRAFT', 'ACTIVE', 'EXPIRED', 'TERMINATED', 'RENEWED'] as const;
export type ContractStatus = (typeof CONTRACT_STATUSES)[number];
/** 8.2.2: the fields PATCH may change while ACTIVE (everything may change in DRAFT). */
export const CONTRACT_ACTIVE_EDITABLE = [
  'contractRef',
  'scope',
  'slaResponseHours',
  'slaResolutionHours',
  'visitsPerYear',
  'penaltyTerms',
  'reminderDays',
  'assetIds',
  'fileIds',
] as const;
/** 8.5.1 `amcStatus` of an asset (computed from its contract). */
export const AMC_STATUSES = ['ACTIVE', 'EXPIRED', 'TERMINATED', 'NONE'] as const;
export type AmcStatus = (typeof AMC_STATUSES)[number];

// ------------------------------------------------------------------ purchase orders (7.3, 7.4)
export const ORDER_TYPES = ['GOODS', 'SERVICE', 'WORKS'] as const;
export type OrderType = (typeof ORDER_TYPES)[number];
export const LINE_ITEM_TYPES = ['GOODS', 'SERVICE'] as const;
export type LineItemType = (typeof LINE_ITEM_TYPES)[number];
export const PO_STATUSES = [
  'DRAFT',
  'PENDING_APPROVAL',
  'CHANGES_REQUESTED',
  'REJECTED',
  'APPROVED',
  'ISSUED',
  'PARTIALLY_RECEIVED',
  'RECEIVED',
  'CLOSED',
  'CANCELLED',
] as const;
export type PoStatus = (typeof PO_STATUSES)[number];
/** BR-21-23: PATCH allowed. */
export const PO_EDITABLE: readonly PoStatus[] = ['DRAFT', 'CHANGES_REQUESTED', 'REJECTED'];
/** BR-21-36: a bill may reference these. */
export const PO_BILLABLE: readonly PoStatus[] = ['ISSUED', 'PARTIALLY_RECEIVED', 'RECEIVED'];
/** BR-21-21 GST rates (strings with 4 decimals, as the API sends them). */
export const GST_RATES = [
  '0.0000',
  '0.2500',
  '3.0000',
  '5.0000',
  '12.0000',
  '18.0000',
  '28.0000',
  '40.0000',
] as const;
export type GstRate = (typeof GST_RATES)[number];

// ------------------------------------------------------------------ vendor bills (7.5)
export const MATCH_STATUSES = ['NOT_APPLICABLE', 'MATCHED', 'VARIANCE'] as const;
export type MatchStatus = (typeof MATCH_STATUSES)[number];
export const BILL_STATUSES = [
  'DRAFT',
  'PENDING_APPROVAL',
  'CHANGES_REQUESTED',
  'REJECTED',
  'APPROVED',
  'PARTIALLY_PAID',
  'PAID',
  'CANCELLED',
] as const;
export type BillStatus = (typeof BILL_STATUSES)[number];
/** Alias used by the public API (8.10). */
export type VendorBillStatus = BillStatus;
export const BILL_EDITABLE: readonly BillStatus[] = ['DRAFT', 'CHANGES_REQUESTED', 'REJECTED'];
/** BR-21-37: bills counted in the FY TDS aggregate; PO `billedTaxablePaise` counts the same set. */
export const BILL_COUNTED: readonly BillStatus[] = [
  'PENDING_APPROVAL',
  'CHANGES_REQUESTED',
  'APPROVED',
  'PARTIALLY_PAID',
  'PAID',
];
/** 8.4.2 `thresholdCrossed`. */
export const TDS_THRESHOLDS = ['NONE', 'SINGLE', 'AGGREGATE'] as const;
export type TdsThreshold = (typeof TDS_THRESHOLDS)[number];
/** BR-21-42 `errors[0].reason` of `422 VENDOR_BILL_NOT_PAYABLE`. */
export const NOT_PAYABLE_REASONS = [
  'BILL_NOT_APPROVED',
  'VENDOR_BANK_NOT_VERIFIED',
  'PAYMENT_EXCEEDS_OUTSTANDING',
  'PAYMENT_ALREADY_RECORDED',
  'FEATURE_NOT_IN_PLAN',
] as const;
export type NotPayableReason = (typeof NOT_PAYABLE_REASONS)[number];
/** BR-21-35 default ledger head by vendor category (others 5300); fixed-asset leaves allowed besides expense codes `5…`. */
export const LEDGER_BY_CATEGORY: Partial<Record<VendorCategory, string>> = {
  LIFT: '5330',
  PLUMBING: '5320',
  ELECTRICAL: '5310',
  HOUSEKEEPING: '5100',
  SECURITY_AGENCY: '5110',
  GARDENING: '5350',
  PEST_CONTROL: '5360',
  DG_SERVICE: '5340',
  LEGAL_PROFESSIONAL: '5530',
  AUDIT_ACCOUNTING: '5520',
  STATIONERY: '5500',
};
export const DEFAULT_LEDGER = '5300';
export const FIXED_ASSET_LEDGERS = ['1510', '1520', '1530'] as const;
/** BR-21-41 system ledger codes of module 13 (2110 sundry creditors, 2140 TDS payable, 1410 GST input). */
export const LEDGER = {
  vendorPayable: 'VENDOR_PAYABLE',
  tdsPayable: 'TDS_PAYABLE',
  gstInput: 'GST_INPUT',
} as const;

// ------------------------------------------------------------------ assets (7.6)
export const ASSET_STATUSES = [
  'ACTIVE',
  'UNDER_MAINTENANCE',
  'BREAKDOWN',
  'STANDBY',
  'RETIRED',
  'DISPOSED',
] as const;
export type AssetStatus = (typeof ASSET_STATUSES)[number];
/** BR-21-47: no new schedules or work orders. */
export const ASSET_ENDED: readonly AssetStatus[] = ['RETIRED', 'DISPOSED'];
export const DEPRECIATION_METHODS = ['NONE', 'SLM', 'WDV'] as const;
export type DepreciationMethod = (typeof DEPRECIATION_METHODS)[number];
export const STATUTORY_TYPES = [
  'NONE',
  'LIFT_LICENCE',
  'FIRE_NOC',
  'PRESSURE_VESSEL',
  'ELECTRICAL_INSPECTION',
  'POLLUTION_CONSENT',
  'OTHER',
] as const;
export type StatutoryType = (typeof STATUTORY_TYPES)[number];
/** BR-21-51 `typeLabel` of the compliance item title. */
export const STATUTORY_LABEL: Record<StatutoryType, string> = {
  NONE: '',
  LIFT_LICENCE: 'Lift licence',
  FIRE_NOC: 'Fire NOC',
  PRESSURE_VESSEL: 'Pressure vessel certificate',
  ELECTRICAL_INSPECTION: 'Electrical inspection',
  POLLUTION_CONSENT: 'Pollution consent',
  OTHER: 'Statutory certificate',
};
export const QR_LAYOUTS = ['A4_24', 'A4_8'] as const;
export type QrLayout = (typeof QR_LAYOUTS)[number];
/** BR-21-50: the URL a QR tag encodes. */
export const QR_BASE_URL = 'https://work.societyapp.in/a/';

// ------------------------------------------------------------------ schedules and work orders (7.7, 7.8)
export const SCHEDULE_WORK_TYPES = ['PREVENTIVE', 'INSPECTION'] as const;
export type ScheduleWorkType = (typeof SCHEDULE_WORK_TYPES)[number];
export const TRIGGER_TYPES = ['CALENDAR', 'METER', 'CALENDAR_OR_METER'] as const;
export type TriggerType = (typeof TRIGGER_TYPES)[number];
export const FREQUENCIES = ['DAILY', 'WEEKLY', 'MONTHLY', 'QUARTERLY', 'HALF_YEARLY', 'YEARLY'] as const;
export type Frequency = (typeof FREQUENCIES)[number];
/** BR-21-53 months per step of the month-based frequencies. */
export const MONTH_STEP: Partial<Record<Frequency, number>> = {
  MONTHLY: 1,
  QUARTERLY: 3,
  HALF_YEARLY: 6,
  YEARLY: 12,
};
export const ASSIGNEE_TYPES = ['UNASSIGNED', 'STAFF', 'VENDOR'] as const;
export type AssigneeType = (typeof ASSIGNEE_TYPES)[number];
export const SCHEDULE_STATUSES = ['ACTIVE', 'PAUSED', 'ARCHIVED'] as const;
export type ScheduleStatus = (typeof SCHEDULE_STATUSES)[number];
export const WORK_ORDER_SOURCES = ['SCHEDULE', 'TICKET', 'ADHOC'] as const;
export type WorkOrderSource = (typeof WORK_ORDER_SOURCES)[number];
export const WORK_TYPES = [
  'PREVENTIVE',
  'CORRECTIVE',
  'BREAKDOWN',
  'INSPECTION',
  'INSTALLATION',
  'OTHER',
] as const;
export type WorkType = (typeof WORK_TYPES)[number];
export const WORK_ORDER_STATUSES = [
  'OPEN',
  'ASSIGNED',
  'IN_PROGRESS',
  'ON_HOLD',
  'COMPLETED',
  'VERIFIED',
  'CANCELLED',
] as const;
export type WorkOrderStatus = (typeof WORK_ORDER_STATUSES)[number];
/** Non-terminal work orders (BR-21-57 one per ticket; BR-21-12 vendor in use). */
export const WORK_ORDER_OPEN: readonly WorkOrderStatus[] = [
  'OPEN',
  'ASSIGNED',
  'IN_PROGRESS',
  'ON_HOLD',
  'COMPLETED',
];
/** 8.7.1 `overdue`: past `dueAt` and not one of these. */
export const WORK_ORDER_DONE: readonly WorkOrderStatus[] = ['COMPLETED', 'VERIFIED', 'CANCELLED'];
export const WORK_ACTIONS = ['START', 'HOLD', 'RESUME', 'COMPLETE'] as const;
export type WorkAction = (typeof WORK_ACTIONS)[number];
export const VERIFY_DECISIONS = ['APPROVE', 'REOPEN'] as const;
export type VerifyDecision = (typeof VERIFY_DECISIONS)[number];
export const CHECKLIST_RESULTS = ['PASS', 'FAIL', 'PARTIAL'] as const;
export type ChecklistResult = (typeof CHECKLIST_RESULTS)[number];
export const WORKER_LOG_PHASES = ['BEFORE', 'PROGRESS', 'AFTER'] as const;
export type WorkerLogPhase = (typeof WORKER_LOG_PHASES)[number];

// ------------------------------------------------------------------ meters and readings (7.9, 7.10)
export const METER_TYPES = [
  'WATER',
  'ELECTRICITY',
  'GAS',
  'DG_RUN_HOURS',
  'SOLAR_GENERATION',
  'OTHER',
] as const;
export type MeterType = (typeof METER_TYPES)[number];
export const BILLABLE_METER_TYPES = ['WATER', 'ELECTRICITY', 'GAS'] as const satisfies readonly MeterType[];
export type BillableMeterType = (typeof BILLABLE_METER_TYPES)[number];
/** BR-21-55: meters a meter-based schedule may use. */
export const PM_METER_TYPES = ['DG_RUN_HOURS', 'OTHER'] as const satisfies readonly MeterType[];
export const METER_SCOPES = ['SOCIETY_MAIN', 'COMMON', 'UNIT', 'ASSET'] as const;
export type MeterScope = (typeof METER_SCOPES)[number];
export const METER_UOMS = ['KL', 'KWH', 'SCM', 'HOURS', 'UNITS'] as const;
export type MeterUom = (typeof METER_UOMS)[number];
/** BR-21-62: the uom is fixed by the type. */
export const UOM_BY_METER_TYPE: Record<MeterType, MeterUom> = {
  WATER: 'KL',
  ELECTRICITY: 'KWH',
  SOLAR_GENERATION: 'KWH',
  GAS: 'SCM',
  DG_RUN_HOURS: 'HOURS',
  OTHER: 'UNITS',
};
export const METER_STATUSES = ['ACTIVE', 'FAULTY', 'REPLACED', 'REMOVED'] as const;
export type MeterStatus = (typeof METER_STATUSES)[number];
export const READING_TYPES = ['NORMAL', 'RESET', 'ESTIMATED'] as const;
export type ReadingType = (typeof READING_TYPES)[number];
export const READING_SOURCES = ['MANUAL', 'IMPORT', 'WORK_ORDER'] as const;
export type ReadingSource = (typeof READING_SOURCES)[number];
export const READING_FLAGS = ['NONE', 'HIGH', 'ZERO'] as const;
export type ReadingFlag = (typeof READING_FLAGS)[number];
export const READING_STATUSES = ['RECORDED', 'APPROVED', 'REJECTED', 'VOID'] as const;
export type ReadingStatus = (typeof READING_STATUSES)[number];
/** "Live" readings (BR-21-63, `readingDateKey`). */
export const READING_LIVE: readonly ReadingStatus[] = ['RECORDED', 'APPROVED'];
/** BR-21-70 CSV header. */
export const IMPORT_HEADER = 'meterCode,readingDate,readingValue,note';

// ------------------------------------------------------------------ numbers of sections 5 and 8
export const LIMITS = {
  pageMax: 100,
  pageDefault: 20,
  reasonMin: 10,
  reasonMax: 500,
  shortReasonMin: 5,
  shortReasonMax: 300,
  noteMax: 300,
  legalNameMin: 2,
  legalNameMax: 200,
  contactNameMax: 120,
  otherCategoriesMax: 5,
  kycDocsMax: 15,
  paymentTermsMax: 180,
  tdsRateMax: 30,
  bankHolderMax: 150,
  revealPerHour: 10,
  bankChangePerHour: 10,
  qrSheetPerHour: 10,
  contractYearsMax: 10,
  contractValueMax: 10_000_000_000,
  reminderDaysMax: 180,
  slaResponseMax: 720,
  slaResolutionMax: 2160,
  visitsMax: 365,
  contractAssetsMax: 100,
  contractFilesMax: 10,
  poLinesMax: 50,
  quotationsMax: 5,
  quotationAmountMax: 10_000_000_000,
  justificationMin: 10,
  justificationMax: 1000,
  quantityMilliMax: 1_000_000_000,
  ratePaiseMax: 10_000_000_000,
  receiptFilesMax: 10,
  billTaxableMax: 10_000_000_000,
  roundOffMax: 99,
  billFilesMin: 1,
  billFilesMax: 5,
  billDateBackDays: 365,
  invoiceNoMax: 40,
  paymentsMax: 100,
  assetCostMax: 100_000_000_000,
  specsMax: 30,
  assetFilesMax: 20,
  assetParentDepth: 3,
  qrTagsMax: 200,
  qrTokenLength: 16,
  intervalMax: 12,
  leadDaysMax: 30,
  graceDaysMax: 60,
  meterIntervalMax: 1_000_000_000_000,
  readingMax: 1_000_000_000_000_000,
  consumptionMax: 1_000_000_000_000,
  costMax: 10_000_000_000,
  workOrderFilesMax: 10,
  completionFilesMax: 20,
  reopenMax: 5,
  previewOccurrences: 12,
  multiplierMin: '0.0001',
  multiplierMax: '10000.0000',
  readingsPerRequest: 500,
  approveIdsMax: 1000,
  importRowsMax: 2000,
  rangeDaysMax: 366,
  residentMonthsMax: 24,
  residentMonthsDefault: 6,
  medianMinFlats: 10,
  amcRecentExpiredDays: 90,
  kycReminderDays: [30, 7] as readonly number[],
  warrantyReminderDays: 30,
  highConsumptionHistory: 3,
} as const;
/** BR-21-37 TDS thresholds (paise) and rates; data with effective dates live in `vendors.tds.ts`. */
export const TDS = {
  single194C: 3_000_000,
  aggregate194C: 10_000_000,
  aggregate194J: 5_000_000,
} as const;

// ------------------------------------------------------------------ jobs (9.1, queue `vendors`, concurrency 5)
export const JOBS = {
  pmGenerate: 'pm-generate',
  contractReminders: 'contract-reminders',
  kycExpiry: 'kyc-expiry',
  workOrderOverdue: 'work-order-overdue',
  renderPoPdf: 'render-po-pdf',
  renderQrSheet: 'render-qr-sheet',
} as const;
export type VendorsJob = (typeof JOBS)[keyof typeof JOBS];
/**
 * 9.1: the entitlement a per-society job checks with `isFeatureOn` (null = no feature check; skipped societies are logged at info with
 * `ENTITLEMENT_INACTIVE`). `contract-reminders` always runs the expiry part; it checks `procurement.renewal_reminders` itself before sending.
 */
export const JOB_FEATURE: Record<VendorsJob, VendorsEntitlement | null> = {
  'pm-generate': ENT.autoWorkOrders,
  'contract-reminders': ENT.contracts,
  'kyc-expiry': ENT.vendorMaster,
  'work-order-overdue': ENT.assetRegister,
  'render-po-pdf': null,
  'render-qr-sheet': null,
};
/** 9.1 schedules (society local times are read as IST, as every module does; the processor walks the societies). */
export const JOB_SCHEDULE = {
  'pm-generate': { dailyAtIst: '05:00' },
  'contract-reminders': { dailyAtIst: '09:00' },
  'kyc-expiry': { dailyAtIst: '08:00' },
  'work-order-overdue': { hourlyAtMinute: 10 },
} as const;
/** 9.1 jobIds. */
export const jobIdPm = (societyId: number, localDate: string): string => `pm:${societyId}:${localDate}`;
export const jobIdQrSheet = (requestId: string): string => `qr-sheet:${requestId}`;
export const jobIdPoPdf = (purchaseOrderId: number): string => `po-pdf:${purchaseOrderId}`;

// ------------------------------------------------------------------ audit actions (9.2)
export const AUDIT = {
  vendorCreated: 'vendors.vendor.created',
  vendorUpdated: 'vendors.vendor.updated',
  vendorDeleted: 'vendors.vendor.deleted',
  vendorStatusChanged: 'vendors.vendor.status_changed',
  bankChanged: 'vendors.vendor.bank_details_changed',
  bankVerified: 'vendors.vendor.bank_details_verified',
  bankRejected: 'vendors.vendor.bank_details_rejected',
  bankRevealed: 'vendors.vendor.bank_details_revealed',
  portalInvited: 'vendors.vendor.portal_invited',
  portalRevoked: 'vendors.vendor.portal_revoked',
  contractCreated: 'vendors.contract.created',
  contractUpdated: 'vendors.contract.updated',
  contractActivated: 'vendors.contract.activated',
  contractTerminated: 'vendors.contract.terminated',
  contractRenewalCreated: 'vendors.contract.renewal_created',
  contractExpired: 'vendors.contract.expired',
  contractDeleted: 'vendors.contract.deleted',
  poCreated: 'vendors.purchase_order.created',
  poUpdated: 'vendors.purchase_order.updated',
  poDeleted: 'vendors.purchase_order.deleted',
  poSubmitted: 'vendors.purchase_order.submitted',
  poWithdrawn: 'vendors.purchase_order.withdrawn',
  poApproved: 'vendors.purchase_order.approved',
  poRejected: 'vendors.purchase_order.rejected',
  poChangesRequested: 'vendors.purchase_order.changes_requested',
  poIssued: 'vendors.purchase_order.issued',
  poReceived: 'vendors.purchase_order.received',
  poCancelled: 'vendors.purchase_order.cancelled',
  poClosed: 'vendors.purchase_order.closed',
  billCreated: 'vendors.vendor_bill.created',
  billUpdated: 'vendors.vendor_bill.updated',
  billDeleted: 'vendors.vendor_bill.deleted',
  billSubmitted: 'vendors.vendor_bill.submitted',
  billWithdrawn: 'vendors.vendor_bill.withdrawn',
  billApproved: 'vendors.vendor_bill.approved',
  billRejected: 'vendors.vendor_bill.rejected',
  billChangesRequested: 'vendors.vendor_bill.changes_requested',
  billCancelled: 'vendors.vendor_bill.cancelled',
  billPaymentRecorded: 'vendors.vendor_bill.payment_recorded',
  billPaymentReversed: 'vendors.vendor_bill.payment_reversed',
  assetCreated: 'vendors.asset.created',
  assetUpdated: 'vendors.asset.updated',
  assetDeleted: 'vendors.asset.deleted',
  assetStatusChanged: 'vendors.asset.status_changed',
  assetQrRotated: 'vendors.asset.qr_rotated',
  scheduleCreated: 'vendors.schedule.created',
  scheduleUpdated: 'vendors.schedule.updated',
  scheduleStatusChanged: 'vendors.schedule.status_changed',
  occurrenceMissed: 'vendors.schedule.occurrence_missed',
  woCreated: 'vendors.work_order.created',
  woUpdated: 'vendors.work_order.updated',
  woAssigned: 'vendors.work_order.assigned',
  woStarted: 'vendors.work_order.started',
  woHeld: 'vendors.work_order.held',
  woResumed: 'vendors.work_order.resumed',
  woCompleted: 'vendors.work_order.completed',
  woVerified: 'vendors.work_order.verified',
  woReopened: 'vendors.work_order.reopened',
  woCancelled: 'vendors.work_order.cancelled',
  woChecklistRecorded: 'vendors.work_order.checklist_recorded',
  /** 8.11 (module 28 additions). */
  woDeclined: 'vendors.work_order.declined',
  woWorkerLog: 'vendors.work_order.worker_log',
  meterCreated: 'vendors.meter.created',
  meterUpdated: 'vendors.meter.updated',
  meterReplaced: 'vendors.meter.replaced',
  readingRecorded: 'vendors.reading.recorded',
  readingUpdated: 'vendors.reading.updated',
  readingDeleted: 'vendors.reading.deleted',
  readingApproved: 'vendors.reading.approved',
  readingRejected: 'vendors.reading.rejected',
  readingVoided: 'vendors.reading.voided',
  readingImported: 'vendors.reading.imported',
  readingBilled: 'vendors.reading.billed',
} as const;
export type VendorsAuditAction = (typeof AUDIT)[keyof typeof AUDIT];

// ------------------------------------------------------------------ realtime (9.3)
export const RT = {
  workOrderChanged: 'vendors.work_order.changed',
  purchaseOrderChanged: 'vendors.purchase_order.changed',
  billChanged: 'vendors.vendor_bill.changed',
  taskChanged: 'work.task.changed',
} as const;
export const roomAdmin = (societyId: number): string => `society:${societyId}:admin`;
export const roomUser = (userId: number): string => `user:${userId}`;

// ------------------------------------------------------------------ notification templates (section 10)
export const NOTIFY = {
  bankChanged: 'vendors.bank_details_changed',
  bankDecided: 'vendors.bank_details_decided',
  kycExpiring: 'vendors.kyc_expiring',
  contractExpiring: 'vendors.contract_expiring',
  contractExpired: 'vendors.contract_expired',
  warrantyExpiring: 'vendors.warranty_expiring',
  poIssued: 'vendors.po_issued',
  billCancelled: 'vendors.bill_cancelled',
  billPaymentRecorded: 'vendors.bill_payment_recorded',
  woAssigned: 'vendors.work_order_assigned',
  woUnassigned: 'vendors.work_order_unassigned',
  woOverdue: 'vendors.work_order_overdue',
  woCompleted: 'vendors.work_order_completed',
  woReopened: 'vendors.work_order_reopened',
  woChecklistFailed: 'vendors.work_order_checklist_failed',
  readingsFlagged: 'vendors.readings_flagged',
  qrSheetReady: 'vendors.qr_sheet_ready',
} as const;
export type VendorsTemplateKey = (typeof NOTIFY)[keyof typeof NOTIFY];

// ------------------------------------------------------------------ error codes (section 12 and the standard codes it uses)
export const ERR = {
  validationFailed: 'VALIDATION_FAILED',
  invalidGstin: 'INVALID_GSTIN',
  invalidPan: 'INVALID_PAN',
  gstinPanMismatch: 'GSTIN_PAN_MISMATCH',
  invalidIfsc: 'INVALID_IFSC',
  reauthRequired: 'REAUTH_REQUIRED',
  featureNotInPlan: 'FEATURE_NOT_IN_PLAN',
  permissionDenied: 'PERMISSION_DENIED',
  notTheRequester: 'NOT_THE_REQUESTER',
  vendorNotFound: 'VENDOR_NOT_FOUND',
  contractNotFound: 'CONTRACT_NOT_FOUND',
  purchaseOrderNotFound: 'PURCHASE_ORDER_NOT_FOUND',
  billNotFound: 'VENDOR_BILL_NOT_FOUND',
  assetNotFound: 'ASSET_NOT_FOUND',
  scheduleNotFound: 'SCHEDULE_NOT_FOUND',
  workOrderNotFound: 'WORK_ORDER_NOT_FOUND',
  meterNotFound: 'METER_NOT_FOUND',
  readingNotFound: 'READING_NOT_FOUND',
  locationNotFound: 'LOCATION_NOT_FOUND',
  unitNotFound: 'UNIT_NOT_FOUND',
  staffNotFound: 'STAFF_NOT_FOUND',
  checklistTemplateNotFound: 'CHECKLIST_TEMPLATE_NOT_FOUND',
  fileNotFound: 'FILE_NOT_FOUND',
  staleVersion: 'STALE_VERSION',
  invalidState: 'INVALID_STATE',
  makerChecker: 'MAKER_CHECKER_VIOLATION',
  idempotencyKeyReused: 'IDEMPOTENCY_KEY_REUSED',
  vendorGstinExists: 'VENDOR_GSTIN_EXISTS',
  vendorInUse: 'VENDOR_IN_USE',
  portalAccessActive: 'PORTAL_ACCESS_ACTIVE',
  portalAlreadyEnabled: 'PORTAL_ALREADY_ENABLED',
  portalUserInUse: 'PORTAL_USER_IN_USE',
  alreadyMember: 'ALREADY_MEMBER',
  bankDetailsUnchanged: 'BANK_DETAILS_UNCHANGED',
  alreadyRenewed: 'ALREADY_RENEWED',
  approvalAlreadyPending: 'APPROVAL_ALREADY_PENDING',
  poHasActivity: 'PO_HAS_ACTIVITY',
  pdfNotReady: 'PDF_NOT_READY',
  duplicateVendorInvoice: 'DUPLICATE_VENDOR_INVOICE',
  billHasPayments: 'BILL_HAS_PAYMENTS',
  periodLocked: 'PERIOD_LOCKED',
  assetInUse: 'ASSET_IN_USE',
  workOrderExistsForTicket: 'WORK_ORDER_EXISTS_FOR_TICKET',
  meterCodeExists: 'METER_CODE_EXISTS',
  billableMeterExists: 'BILLABLE_METER_EXISTS',
  readingOutOfOrder: 'READING_OUT_OF_ORDER',
  readingNotLatest: 'READING_NOT_LATEST',
  previousReadingNotApproved: 'PREVIOUS_READING_NOT_APPROVED',
  readingBilled: 'READING_BILLED',
  fileNotReady: 'FILE_NOT_READY',
  vendorNotActive: 'VENDOR_NOT_ACTIVE',
  vendorBlacklisted: 'VENDOR_BLACKLISTED',
  vendorKycExpired: 'VENDOR_KYC_EXPIRED',
  invalidContractDates: 'INVALID_CONTRACT_DATES',
  contractNotActive: 'CONTRACT_NOT_ACTIVE',
  gstNotAllowed: 'GST_NOT_ALLOWED',
  gstSplitInvalid: 'GST_SPLIT_INVALID',
  quotationsRequired: 'QUOTATIONS_REQUIRED',
  quotationJustificationRequired: 'QUOTATION_JUSTIFICATION_REQUIRED',
  quotationVendorMismatch: 'QUOTATION_VENDOR_MISMATCH',
  invalidLedgerAccount: 'INVALID_LEDGER_ACCOUNT',
  receiptExceedsOrder: 'RECEIPT_EXCEEDS_ORDER',
  receiptBelowBilled: 'RECEIPT_BELOW_BILLED',
  completionEvidenceRequired: 'COMPLETION_EVIDENCE_REQUIRED',
  poNotBillable: 'PO_NOT_BILLABLE',
  poVendorMismatch: 'PO_VENDOR_MISMATCH',
  billTotalMismatch: 'BILL_TOTAL_MISMATCH',
  billCopyRequired: 'BILL_COPY_REQUIRED',
  billVarianceReasonRequired: 'BILL_VARIANCE_REASON_REQUIRED',
  tdsReasonRequired: 'TDS_REASON_REQUIRED',
  tdsInvalid: 'TDS_INVALID',
  dateOutOfRange: 'DATE_OUT_OF_RANGE',
  billNotPayable: 'VENDOR_BILL_NOT_PAYABLE',
  billPaymentNotFound: 'VENDOR_BILL_PAYMENT_NOT_FOUND',
  journalNotBalanced: 'JOURNAL_NOT_BALANCED',
  fileNotLinkable: 'FILE_NOT_LINKABLE',
  invalidParentAsset: 'INVALID_PARENT_ASSET',
  assetNotActive: 'ASSET_NOT_ACTIVE',
  scheduleTargetRequired: 'SCHEDULE_TARGET_REQUIRED',
  workTargetRequired: 'WORK_TARGET_REQUIRED',
  invalidRecurrence: 'INVALID_RECURRENCE',
  meterTypeMismatch: 'METER_TYPE_MISMATCH',
  assigneeNotEligible: 'ASSIGNEE_NOT_ELIGIBLE',
  checklistPending: 'CHECKLIST_PENDING',
  meterReadingRequired: 'METER_READING_REQUIRED',
  reopenLimitReached: 'REOPEN_LIMIT_REACHED',
  readingDecreased: 'READING_DECREASED',
  readingPhotoRequired: 'READING_PHOTO_REQUIRED',
  importInvalid: 'IMPORT_INVALID',
  importTooLarge: 'IMPORT_TOO_LARGE',
  importHeaderInvalid: 'IMPORT_HEADER_INVALID',
  workLogEmpty: 'WORK_LOG_EMPTY',
  societySuspended: 'SOCIETY_SUSPENDED',
  societyClosed: 'SOCIETY_CLOSED',
  rateLimited: 'RATE_LIMITED',
  notImplemented: 'NOT_IMPLEMENTED',
} as const;
export type VendorsErrorCode = (typeof ERR)[keyof typeof ERR];
/** Warnings in `data.warnings[]` (section 12). */
export const WARN = {
  bankAccountShared: 'BANK_ACCOUNT_SHARED',
  vendorKycExpired: 'VENDOR_KYC_EXPIRED',
} as const;
/** Module 08 unit guard reason (BR-21-72). */
export const UNIT_GUARD_REASON = 'UNIT_HAS_ACTIVE_METER';
/** Module 03 / 14 errors that pass through unchanged. */
export const PASS_THROUGH: readonly string[] = [
  ERR.alreadyMember,
  ERR.notTheRequester,
  ERR.approvalAlreadyPending,
  ERR.periodLocked,
  ERR.journalNotBalanced,
];

// ------------------------------------------------------------------ approvals (8.12)
export const APPROVAL_TYPE = { purchaseOrder: 'PURCHASE_ORDER', bill: 'VENDOR_BILL' } as const;
/** BR-21-40 `categoryKey` of a bill with a variance. */
export const VARIANCE_CATEGORY = 'VARIANCE';
/** Module 01 number series (§7.5; `WORK_ORDER` and `VENDOR_BILL` already exist in the CHECK and `SERIES_PREFIX`). */
export const SERIES = {
  purchaseOrder: 'PURCHASE_ORDER',
  bill: 'VENDOR_BILL',
  workOrder: 'WORK_ORDER',
} as const;
/** Purge order (registry highest first): after module 13 (130, `expenses` reference bills) and 15 (150), before 09 / 08. */
export const PURGE_ORDER = 100;
