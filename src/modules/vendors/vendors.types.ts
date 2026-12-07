import type {
  AssetStatus,
  BankStatus,
  BillStatus,
  ChecklistResult,
  PoStatus,
  Priority,
  VendorStatus,
  WorkOrderStatus,
} from './vendors.constants';

/** Settings of section 17 (module 08 registry, defaults applied) plus module 13's `finance.gstInputClaimable`. */
export interface VendorsSettings {
  kycBlockOnExpiry: boolean;
  minQuotations: number;
  quotationsRequiredAbovePaise: number;
  /** Decimal string, e.g. `'2.0000'`. */
  billVarianceTolerancePct: string;
  billVarianceToleranceMaxPaise: number;
  /** Parsed `'60,30,7'` → `[60, 30, 7]` (descending, distinct). */
  contractReminderDays: number[];
  workOrderSignOffRequired: boolean;
  readingPhotoRequired: boolean;
  /** Decimal string, e.g. `'3.0000'`. */
  highConsumptionFactor: string;
  gstInputClaimable: boolean;
}

/** Response warning (`warnings[]`): `VENDOR_KYC_EXPIRED`, `BANK_ACCOUNT_SHARED` (with `vendorCode`), …. */
export interface Warning {
  code: string;
  message?: string;
  [detail: string]: unknown;
}

export interface Paged<T> {
  data: T[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
}

// ------------------------------------------------------------------ 8.10 service API shapes
export interface VendorSummary {
  id: number;
  name: string;
  vendorCode: string;
  legalName: string;
  status: VendorStatus;
  bankStatus: BankStatus;
  bankMasked: string | null;
}
export interface AssignableVendor {
  id: number;
  name: string;
  status: VendorStatus;
  portalUserId: number | null;
}
export interface PortalVendor {
  id: number;
  vendorCode: string;
  legalName: string;
  status: VendorStatus;
}
export interface AssetSummary {
  id: number;
  assetCode: string;
  name: string;
  status: AssetStatus;
  locationNodeId: number | null;
}
export interface PayableBill {
  id: number;
  vendorId: number;
  billNo: string;
  outstandingPaise: number;
  status: BillStatus;
}
export interface BillPaymentResult {
  status: BillStatus;
  paidPaise: number;
  outstandingPaise: number;
}
export interface TicketWorkOrderInput {
  ticketId: number;
  vendorId: number;
  title: string;
  description?: string;
  unitId?: number;
  locationNodeId?: number;
  assetId?: number;
  priority: Priority;
  dueAt: Date;
}
export interface BillingQuantity {
  meterType: 'WATER' | 'ELECTRICITY' | 'GAS';
  unitId: number;
  quantityMilli: bigint;
  readingIds: number[];
  meterIds: number[];
  isEstimated: boolean;
}
export interface AssetsDashboard {
  total: number;
  byStatus: Record<AssetStatus, number>;
  amcExpiring30: number;
  statutoryDue30: number;
  openWorkOrders: number;
  overdueWorkOrders: number;
}
export interface VendorPaymentsTdsQuery {
  from: string;
  to: string;
  vendorId?: number;
  tdsSection?: 'NONE' | '194C' | '194J';
  page: number;
  limit: number;
  sortBy: 'vendorName' | 'billedPaise' | 'paidPaise' | 'tdsPaise';
  sortDir: 'asc' | 'desc';
  buildingIds?: number[];
}
export interface VendorPaymentsTdsResult {
  rows: {
    vendorId: number;
    vendorCode: string;
    vendorName: string;
    pan: string | null;
    tdsSection: string;
    billCount: number;
    taxableValuePaise: number;
    billedPaise: number;
    paidPaise: number;
    tdsDeductedPaise: number;
  }[];
  total: number;
  totals: { billedPaise: number; paidPaise: number; tdsDeductedPaise: number };
  depositsBySection: {
    tdsSection: string;
    deductedPaise: number;
    depositedPaise: number;
    pendingDepositPaise: number;
  }[];
}

// ------------------------------------------------------------------ 8.11 work app shapes
export interface WorkerWorkOrderDto {
  id: number;
  workOrderNo: string;
  title: string;
  description: string | null;
  workType: string;
  priority: Priority;
  status: WorkOrderStatus;
  dueAt: string;
  acceptedAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  asset: { id: number; assetCode: string; name: string } | null;
  locationLabel: string | null;
  unit: { id: number; label: string } | null;
  photoRequired: boolean;
  checklist: { templateId: number; runId: number | null; result: ChecklistResult | null } | null;
  /** Only the caller's own cost entries; never other parties' costs or bank data. */
  labourCostPaise: number;
  materialCostPaise: number;
  otherCostPaise: number;
  version: number;
}
export interface WorkerAction {
  action: 'START' | 'HOLD' | 'RESUME' | 'COMPLETE';
  holdReason?: string;
  completionNote?: string;
  labourCostPaise?: number;
  materialCostPaise?: number;
  otherCostPaise?: number;
  meterReadingMilli?: number;
  fileIds?: number[];
  version: number;
}
export interface VendorPoListItem {
  id: number;
  poNumber: string;
  title: string;
  status: PoStatus;
  totalPaise: number;
  orderDate: string;
}
export interface VendorPoDetail {
  id: number;
  poNumber: string;
  title: string;
  status: PoStatus;
  orderDate: string;
  lines: {
    description: string;
    quantity: string;
    unit: string;
    ratePaise: number;
    gstPercent: string;
    amountPaise: number;
  }[];
  subtotalPaise: number;
  gstPaise: number;
  totalPaise: number;
  terms: string | null;
}
