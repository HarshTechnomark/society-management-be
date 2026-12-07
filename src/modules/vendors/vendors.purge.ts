import { QueryTypes } from 'sequelize';
import { sequelize } from '../../models';
import { registerPurgeHandler, registerRetentionExpiryHandler } from '../societies/societies.purge';
import { PURGE_ORDER } from './vendors.constants';

/**
 * Module 05 purge handler of module 21 (section 13). Order 100: handlers run from the highest order down, so this runs after modules 20 (200,
 * `society_staff.vendorId`), 15 (150; `work_orders.ticketId` is SET NULL anyway) and 13 (130, expenses), and before 14 (105 is higher: approvals
 * run first; our rows keep only the request id, no FK) and 08 (locations, units).
 *
 * Operational rows are deleted: readings, work orders, schedules, meters, assets (children first, self references cleared). Financial documents
 * (`purchase_orders`, `purchase_order_lines`, `vendor_bills`) and the vendors and contracts they reference are KEPT until the end of the
 * financial retention; vendors that are kept are anonymised now (contact, address, bank, KYC, notes, portal user cleared; name, code, GSTIN and
 * PAN stay because the bills need them). `deleteRetained` removes them when module 05 runs the retention expiry.
 */
const BATCH = 1000;
const OPERATIONAL = ['utility_readings', 'work_orders', 'maintenance_schedules', 'utility_meters', 'assets'];
const CLEAR_BEFORE: Record<string, string[]> = {
  utility_readings: [
    'UPDATE utility_readings SET previousReadingId = NULL WHERE societyId = :societyId AND previousReadingId IS NOT NULL',
  ],
  utility_meters: [
    'UPDATE utility_meters SET replacedByMeterId = NULL WHERE societyId = :societyId AND replacedByMeterId IS NOT NULL',
  ],
  assets: [
    'UPDATE purchase_order_lines l JOIN purchase_orders p ON p.id = l.purchaseOrderId SET l.assetId = NULL WHERE p.societyId = :societyId AND l.assetId IS NOT NULL',
    'UPDATE assets SET parentAssetId = NULL WHERE societyId = :societyId AND parentAssetId IS NOT NULL',
  ],
};
export const PURGE_TABLES = [...OPERATIONAL, 'vendor_contracts', 'vendors'];

async function deleteWhere(table: string, where: string, societyId: number): Promise<number> {
  let total = 0;
  for (;;) {
    const [, meta] = await sequelize.query(
      `DELETE FROM ${table} WHERE ${where} ORDER BY id ASC LIMIT ${BATCH}`,
      {
        replacements: { societyId },
      },
    );
    const n = Number((meta as { affectedRows?: number })?.affectedRows ?? 0);
    total += n;
    if (n < BATCH) return total;
  }
}
async function deleteAll(societyId: number, table: string): Promise<number> {
  for (const sql of CLEAR_BEFORE[table] ?? []) await sequelize.query(sql, { replacements: { societyId } });
  return deleteWhere(table, 'societyId = :societyId', societyId);
}
const USED_BY_FINANCE = (alias: string) =>
  `(EXISTS (SELECT 1 FROM purchase_orders p WHERE p.${alias}) OR EXISTS (SELECT 1 FROM vendor_bills b WHERE b.${alias}))`;

/** File ids held by the society's module 21 rows that this module can see in columns (PO PDFs; others are linked through module 01). */
export async function vendorsFileIdsOf(societyId: number): Promise<number[]> {
  const rows = await sequelize.query<{ id: number | string }>(
    `SELECT photoFileId AS id FROM utility_readings WHERE societyId = :societyId AND photoFileId IS NOT NULL`,
    { replacements: { societyId }, type: QueryTypes.SELECT },
  );
  return rows.map(r => Number(r.id));
}

export async function purgeVendors(societyId: number): Promise<{ deleted: number; anonymised: number }> {
  let deleted = 0;
  for (const table of OPERATIONAL) deleted += await deleteAll(societyId, table);
  // contracts and vendors no financial document references (the self reference reads a DISTINCT derived table: MySQL 1093)
  // a renewal chain goes newest first, one link per pass
  for (;;) {
    const n = await deleteWhere(
      'vendor_contracts',
      `societyId = :societyId AND NOT ${USED_BY_FINANCE('vendorContractId = vendor_contracts.id')} AND vendor_contracts.id NOT IN (SELECT prev FROM (SELECT DISTINCT previousContractId AS prev FROM vendor_contracts WHERE societyId = :societyId AND previousContractId IS NOT NULL) c2)`,
      societyId,
    );
    deleted += n;
    if (!n) break;
  }
  await sequelize.query(
    'UPDATE vendor_contracts SET previousContractId = NULL WHERE societyId = :societyId AND previousContractId IS NOT NULL AND NOT EXISTS (SELECT 1 FROM (SELECT DISTINCT id FROM vendor_contracts) c WHERE c.id = vendor_contracts.previousContractId)',
    { replacements: { societyId } },
  );
  deleted += await deleteWhere(
    'vendors',
    `societyId = :societyId AND NOT ${USED_BY_FINANCE('vendorId = vendors.id')} AND NOT EXISTS (SELECT 1 FROM vendor_contracts c WHERE c.vendorId = vendors.id)`,
    societyId,
  );
  const [, meta] = await sequelize.query(
    `UPDATE vendors SET contactName = 'Removed', mobile = '9999999999', altMobile = NULL, email = NULL, addressLine1 = NULL,
       addressLine2 = NULL, city = NULL, pincode = NULL, notes = NULL, kycDocuments = JSON_ARRAY(), portalUserId = NULL,
       portalStatus = 'NONE', portalInvitationId = NULL, bankAccountHolder = NULL, bankIfsc = NULL, bankAccountNumberEnc = NULL, bankAccountLast4 = NULL,
       bankAccountHash = NULL, pendingBankAccountHolder = NULL, pendingBankIfsc = NULL, pendingBankAccountNumberEnc = NULL,
       pendingBankAccountLast4 = NULL, pendingBankAccountHash = NULL, pendingBankRequestedBy = NULL, pendingBankRequestedAt = NULL,
       bankStatus = 'NONE', bankVerifiedBy = NULL, bankVerifiedAt = NULL
     WHERE societyId = :societyId`,
    { replacements: { societyId } },
  );
  return { deleted, anonymised: Number((meta as { affectedRows?: number })?.affectedRows ?? 0) };
}

/** End of financial retention: bills, PO lines, POs, contracts and vendors (children first). */
export async function deleteRetainedVendors(societyId: number): Promise<{ deleted: number }> {
  let deleted = 0;
  deleted += await deleteWhere(
    'purchase_order_lines',
    'purchaseOrderId IN (SELECT id FROM purchase_orders WHERE societyId = :societyId)',
    societyId,
  );
  await sequelize.query(
    'UPDATE assets SET purchaseOrderId = NULL WHERE societyId = :societyId AND purchaseOrderId IS NOT NULL',
    {
      replacements: { societyId },
    },
  );
  for (const t of ['vendor_bills', 'purchase_orders'])
    deleted += await deleteWhere(t, 'societyId = :societyId', societyId);
  await sequelize.query(
    'UPDATE vendor_contracts SET previousContractId = NULL WHERE societyId = :societyId',
    { replacements: { societyId } },
  );
  for (const t of ['vendor_contracts', 'vendors'])
    deleted += await deleteWhere(t, 'societyId = :societyId', societyId);
  return { deleted };
}

/** Idempotent (the registries are keyed by module). Called by `registerVendors()`. */
export function registerVendorsPurge(): void {
  registerPurgeHandler({ module: 'vendors', order: PURGE_ORDER, tables: PURGE_TABLES, purge: purgeVendors });
  registerRetentionExpiryHandler({
    module: 'vendors',
    order: PURGE_ORDER,
    deleteRetained: deleteRetainedVendors,
  });
}
