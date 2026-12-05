import { QueryTypes } from 'sequelize';
import { sequelize } from '../../models';
import { registerExportProvider, type ExportProvider } from '../societies/societies.exports';

/**
 * Module 05 export provider of module 20 (section 13): the six tables in `id` order, 200 rows at a time. Credentials (`passcodeLookup`,
 * `passcodeEnc`, `qrVersion`) and every generated key are left out; phones stay in full (the export is for the society itself). Paranoid rows
 * (`deletedAt` set) are included. File columns carry ids only.
 */
const BATCH = 200;

export const STAFF_TABLES = [
  'society_staff',
  'staff_shifts',
  'domestic_helps',
  'domestic_help_units',
  'staff_attendance',
  'staff_verifications',
] as const;
type StaffTable = (typeof STAFF_TABLES)[number];

/** Credentials and generated columns never exported. */
export const EXPORT_DROP: Partial<Record<StaffTable, string[]>> = {
  society_staff: [
    'passcodeLookup',
    'passcodeEnc',
    'qrVersion',
    'mobileActiveKey',
    'codeActiveKey',
    'passcodeActiveKey',
    'userActiveKey',
  ],
  domestic_helps: ['passcodeLookup', 'passcodeEnc', 'qrVersion', 'mobileActiveKey', 'passcodeActiveKey'],
  domestic_help_units: ['activeUnitKey'],
  staff_attendance: ['openStaffKey', 'openHelpKey'],
  staff_verifications: ['currentStaffKey', 'currentHelpKey'],
};

export function exportRow(table: StaffTable, row: Record<string, unknown>): Record<string, unknown> {
  const out = { ...row };
  for (const c of EXPORT_DROP[table] ?? []) delete out[c];
  return out;
}

function streamTable(table: StaffTable) {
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

export const staffExportProvider: ExportProvider = {
  module: 'staff',
  tables: STAFF_TABLES.map(name => ({ name, file: `${name}.csv`, stream: streamTable(name) })),
};

/** Registers the provider (idempotent: the registry is keyed by module). Called by `registerStaff()`. */
export function registerStaffExports(): void {
  registerExportProvider(staffExportProvider);
}
