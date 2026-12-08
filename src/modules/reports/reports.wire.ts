import { onAuditCommitted, type AuditedRow } from '../../utils/audit';
import { setGatePorts } from '../gate/gate.ports';
import { setResidentPorts } from '../residents/residents.ports';
import { setVendorsPorts } from '../vendors/vendors.ports';
import { setAmenityPorts } from '../amenities/amenities.ports';
import { setParkingPorts } from '../parking/parking.ports';
import { setBillingPorts } from '../billing/billing.ports';
import { setAccountsPorts } from '../accounts/accounts.ports';
import { setHelpdeskPorts } from '../helpdesk/helpdesk.ports';
import { setStaffPorts } from '../staff/staff.ports';
import { reportsCacheHook } from '../payments/payments.collections.shared';
import { reportsCache } from './reports.cache';
import type { ReportDomain } from './reports.constants';

/**
 * README D5: the real `reportsCache.touch` behind the placeholder ports that modules 09, 11, 12, 13, 15, 17, 18, 19, 20 and 21 call after
 * commit, plus an audit listener for the two owners without a port (16 notices, 23 compliance). Called once at start-up in `server.ts`,
 * `worker.ts` and `scripts/seed.ts` after `wireDocumentsPorts()`; idempotent. Module tests that reset their ports get the recording stubs back.
 */
const touch = (societyId: number, domain: string): void => reportsCache.touch(societyId, domain);

/** Audit action prefixes → domain, for owners that have no touch port. */
const AUDIT_DOMAINS: [RegExp, ReportDomain][] = [
  [/^communication\.notice\./, 'notices'],
  [/^documents\.compliance(_item|_occurrence)?\./, 'compliance'],
];
export function touchFromAudit(row: Pick<AuditedRow, 'societyId' | 'action'>): void {
  if (!row.societyId) return;
  for (const [re, domain] of AUDIT_DOMAINS)
    if (re.test(row.action)) reportsCache.touch(row.societyId, domain);
}

export function wireReportsPorts(): void {
  setGatePorts({ reportsCache: { touch } });
  setResidentPorts({ reportsCache: { touch } });
  setVendorsPorts({ reportsCache: { touch } });
  setAmenityPorts({ reportsCache: { touch } });
  setParkingPorts({ reportsCache: { touch } });
  setBillingPorts({ reports: { touch } });
  setAccountsPorts({ reportsCache: { touch } });
  setHelpdeskPorts({ reportsCache: { touch } });
  setStaffPorts({ reportsCache: { touch } });
  reportsCacheHook.touch = touch;
  onAuditCommitted(touchFromAudit);
}
