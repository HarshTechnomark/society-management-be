import { QueryTypes } from 'sequelize';
import { sequelize } from '../../models';
import { registerExportProvider, type ExportProvider } from '../societies/societies.exports';

/**
 * Module 05 export provider of module 21 (section 13): the ten tables in `id` order, 200 rows at a time. Bank ciphertext and hashes and every
 * generated key are left out (the masked last 4 digits stay). Soft-deleted vendors and assets are included. File columns carry ids only.
 */
const BATCH = 200;

export const VENDORS_TABLES = [
  'vendors',
  'vendor_contracts',
  'assets',
  'purchase_orders',
  'purchase_order_lines',
  'vendor_bills',
  'utility_meters',
  'maintenance_schedules',
  'work_orders',
  'utility_readings',
] as const;
type VendorsTable = (typeof VENDORS_TABLES)[number];

export const EXPORT_DROP: Partial<Record<VendorsTable, string[]>> = {
  vendors: [
    'bankAccountNumberEnc',
    'bankAccountHash',
    'pendingBankAccountNumberEnc',
    'pendingBankAccountHash',
    'gstinKey',
  ],
  vendor_bills: ['vendorInvoiceNoKey'],
  utility_meters: ['billableKey'],
  utility_readings: ['readingDateKey'],
};

export function exportRow(table: VendorsTable, row: Record<string, unknown>): Record<string, unknown> {
  const out = { ...row };
  for (const c of EXPORT_DROP[table] ?? []) delete out[c];
  return out;
}

function streamTable(table: VendorsTable) {
  return async function* (societyId: number): AsyncGenerator<Record<string, unknown>> {
    let last = 0;
    for (;;) {
      const rows = await sequelize.query<Record<string, unknown> & { id: number }>(
        `SELECT * FROM ${table} WHERE societyId = :societyId AND id > :last ORDER BY id ASC LIMIT ${BATCH}`,
        { replacements: { societyId, last }, type: QueryTypes.SELECT },
      );
      if (!rows.length) return;
      for (const r of rows) yield exportRow(table, r);
      last = rows[rows.length - 1]!.id;
    }
  };
}

export const vendorsExportProvider: ExportProvider = {
  module: 'vendors',
  tables: VENDORS_TABLES.map(name => ({ name, file: `${name}.csv`, stream: streamTable(name) })),
};

/** Idempotent (the registry is keyed by module). Called by `registerVendors()`. */
export function registerVendorsExports(): void {
  registerExportProvider(vendorsExportProvider);
}
