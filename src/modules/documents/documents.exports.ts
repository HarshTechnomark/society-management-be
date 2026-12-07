import { QueryTypes } from 'sequelize';
import { sequelize } from '../../models';
import { registerExportProvider, type ExportProvider } from '../societies/societies.exports';

/**
 * Module 05 export provider of module 23 (13.4, 9.2): the twelve tables in `id` order, 200 rows at a time. Generated keys are left out, and
 * so is `documents.extractedText` (search index, rebuilt from the files). The statutory tables are exported in full (BR-23-73).
 */
const BATCH = 200;

export const DOCUMENTS_TABLES = [
  'document_folders',
  'documents',
  'document_versions',
  'member_register_entries',
  'share_certificates',
  'nominations',
  'compliance_items',
  'compliance_occurrences',
  'society_rules',
  'rule_violations',
  'certificate_requests',
  'document_jobs',
] as const;
export type DocumentsTable = (typeof DOCUMENTS_TABLES)[number];

export const EXPORT_DROP: Partial<Record<DocumentsTable, string[]>> = {
  document_folders: ['parentKey', 'activeKey'],
  documents: ['extractedText'],
  member_register_entries: ['activeKey', 'activeOrdinaryKey'],
  share_certificates: ['liveKey', 'pendingDuplicateKey'],
  society_rules: ['publishedKey', 'draftKey'],
  certificate_requests: ['openKey'],
  document_jobs: ['runningPackKey'],
};

export function exportRow(table: DocumentsTable, row: Record<string, unknown>): Record<string, unknown> {
  const out = { ...row };
  for (const c of EXPORT_DROP[table] ?? []) delete out[c];
  return out;
}

function streamTable(table: DocumentsTable) {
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

export const documentsExportProvider: ExportProvider = {
  module: 'documents',
  tables: DOCUMENTS_TABLES.map(name => ({ name, file: `${name}.csv`, stream: streamTable(name) })),
};

/** Idempotent (the registry is keyed by module). Called by `registerDocuments()`. */
export function registerDocumentsExports(): void {
  registerExportProvider(documentsExportProvider);
}
