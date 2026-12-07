import { sequelize } from '../../models';
import { registerPurgeHandler, registerRetentionExpiryHandler } from '../societies/societies.purge';
import { PURGE_ORDER, STATUTORY_TABLES } from './documents.constants';
import { purgeRetainedFinancial } from './documents.library.jobs';

/**
 * Module 05 purge handler of module 23 (13.4, 9.2). Order 170 (README D7): runs after module 19 (190, `parking_violations` reference our
 * violations) and before 16, 14, 11, 09, 08 whose rows our FKs reference. Not financial (`invoices` are only referenced).
 *
 * The three statutory tables (`member_register_entries`, `share_certificates`, `nominations`) are exported but NEVER deleted (BR-23-73); the
 * residents and units they reference stay too (README D8, part 23.3). Everything else is deleted children first; folders deepest first
 * (`ck_df_root` forbids clearing `parentId`), `documents.currentVersionId` cleared before the versions go.
 */
const CLEAR: string[] = ['UPDATE documents SET currentVersionId = NULL WHERE societyId = :societyId'];
export const PURGE_TABLES = [
  'certificate_requests',
  'document_jobs',
  'compliance_occurrences',
  'compliance_items',
  'rule_violations',
  'society_rules',
  'document_versions',
  'documents',
  'document_folders',
];
/** Deepest folders first so `fk_df_parent` never blocks. */
const ORDER_BY: Record<string, string> = { document_folders: ' ORDER BY depth DESC, id DESC' };

export async function purgeDocuments(societyId: number): Promise<{ deleted: number; anonymised: number }> {
  return sequelize.transaction(async t => {
    for (const sql of CLEAR) await sequelize.query(sql, { replacements: { societyId }, transaction: t });
    let deleted = 0;
    for (const table of PURGE_TABLES) {
      const [, meta] = await sequelize.query(
        `DELETE FROM ${table} WHERE societyId = :societyId${ORDER_BY[table] ?? ''}`,
        { replacements: { societyId }, transaction: t },
      );
      deleted += Number((meta as { affectedRows?: number })?.affectedRows ?? 0);
    }
    return { deleted, anonymised: 0 };
  });
}

/**
 * BR-05-38 retention expiry (9.2): library documents of category FINANCIAL and AUDIT_REPORT kept for financial retention. Part 23.1 fills the
 * body (purge the file bytes of those versions, mark the documents PURGED); the statutory tables are never touched.
 */
export async function deleteRetainedDocuments(societyId: number): Promise<{ deleted: number }> {
  return purgeRetainedFinancial(societyId); // 23.1
}

/** Idempotent (the registries are keyed by module). Called by `registerDocuments()`. */
export function registerDocumentsPurge(): void {
  registerPurgeHandler({
    module: 'documents',
    order: PURGE_ORDER,
    tables: PURGE_TABLES,
    purge: purgeDocuments,
  });
  registerRetentionExpiryHandler({
    module: 'documents',
    order: PURGE_ORDER,
    deleteRetained: societyId => deleteRetainedDocuments(societyId),
  });
}
export { STATUTORY_TABLES };
