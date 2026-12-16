import { QueryTypes } from 'sequelize';
import { sequelize } from '../../models';
import type { ExportProvider } from '../societies/societies.exports';
import { maskMobile } from './gate.crypto';

/**
 * Module 05 export provider of module 17 (section 13): the 14 tables in `id` order, 200 rows at a time. Visitors carry masked mobiles; guard devices
 * leave out PIN hashes, token and pairing hashes; passes and deliveries leave out code hashes and ciphertexts; blacklist entries leave out the mobile hash.
 */
const BATCH = 200;

export const GATE_TABLES = [
  'visitors',
  'visitor_passes',
  'guard_devices',
  'blacklist_entries',
  'visitor_entries',
  'deliveries',
  'guard_shifts',
  'patrol_checkpoints',
  'patrol_rounds',
  'security_incidents',
  'patrol_scans',
  'sos_alerts',
  'access_cards',
  'key_register_entries',
] as const;
type GateTable = (typeof GATE_TABLES)[number];

/** Columns never exported (secrets and generated keys built from them). */
export const EXPORT_DROP: Partial<Record<GateTable, string[]>> = {
  visitors: ['mobileHash'],
  visitor_passes: ['codeHash', 'codeEnc', 'activeCodeKey', 'qrNonce'],
  guard_devices: ['guardPins', 'deviceTokenHash', 'pairingCodeHash'],
  blacklist_entries: ['mobileHash', 'mobileEnc', 'activeMobileKey'],
  deliveries: ['collectCodeHash', 'collectCodeEnc'],
};
/** Columns exported masked (`98XXXXX678`). */
const MASK: Partial<Record<GateTable, string[]>> = {
  visitors: ['mobile'],
  visitor_passes: ['visitorMobile'],
  key_register_entries: ['issuedToMobile'],
};

export function exportRow(table: GateTable, row: Record<string, unknown>): Record<string, unknown> {
  const out = { ...row };
  for (const c of EXPORT_DROP[table] ?? []) delete out[c];
  for (const c of MASK[table] ?? []) if (c in out) out[c] = maskMobile(out[c] as string | null);
  return out;
}

function streamTable(table: GateTable) {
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

export const gateExportProvider: ExportProvider = {
  module: 'gate',
  tables: GATE_TABLES.map(name => ({ name, file: `${name}.csv`, stream: streamTable(name) })),
};
