import { QueryTypes } from 'sequelize';
import { sequelize } from '../../models';
import { registerExportProvider, type ExportProvider } from '../societies/societies.exports';

/**
 * Module 05 export provider of module 26 (BR-26-68, 13.4): the ten tables per society in `id` order, 200 rows at a time. Soft-deleted rows
 * (and rows in status DELETED) are left out; `statusBeforeHide`, `filterFlags`, generated keys and the ledger `dedupeKey` (it holds the
 * reporter's user id) are dropped; on REPORT rows the reporter id is replaced by the word `reporter`.
 */
const BATCH = 200;
export const COMMUNITY_TABLES = [
  'groups',
  'events',
  'posts',
  'post_comments',
  'post_reactions',
  'post_reports',
  'event_rsvps',
  'marketplace_listings',
  'group_members',
  'lost_found_items',
] as const;
export type CommunityTable = (typeof COMMUNITY_TABLES)[number];

const PARANOID = new Set<CommunityTable>([
  'groups',
  'events',
  'posts',
  'post_comments',
  'marketplace_listings',
  'lost_found_items',
]);
const WITH_DELETED_STATUS = new Set<CommunityTable>([
  'posts',
  'post_comments',
  'marketplace_listings',
  'lost_found_items',
]);
const DROP = ['statusBeforeHide', 'filterFlags', 'activeNameKey', 'targetKey', 'dedupeKey', 'deletedAt'];

export function exportRow(table: CommunityTable, row: Record<string, unknown>): Record<string, unknown> {
  const out = { ...row };
  for (const c of DROP) delete out[c];
  if (table === 'post_reports' && out.kind === 'REPORT') {
    out.actorUserId = 'reporter';
    out.actorUnitId = 'reporter';
    out.createdBy = 'reporter';
    out.updatedBy = 'reporter';
  }
  return out;
}

function streamTable(table: CommunityTable) {
  const where = [
    'societyId = :societyId',
    'id > :last',
    ...(PARANOID.has(table) ? ['deletedAt IS NULL'] : []),
    ...(WITH_DELETED_STATUS.has(table) ? ["status <> 'DELETED'"] : []),
  ].join(' AND ');
  return async function* (societyId: number): AsyncGenerator<Record<string, unknown>> {
    let last = 0;
    for (;;) {
      const rows = await sequelize.query<Record<string, unknown> & { id: number }>(
        `SELECT * FROM \`${table}\` WHERE ${where} ORDER BY id ASC LIMIT ${BATCH}`,
        { replacements: { societyId, last }, type: QueryTypes.SELECT },
      );
      if (!rows.length) return;
      for (const r of rows) yield exportRow(table, r);
      last = Number(rows[rows.length - 1]!.id);
    }
  };
}

export const communityExportProvider: ExportProvider = {
  module: 'community',
  tables: COMMUNITY_TABLES.map(name => ({ name, file: `${name}.csv`, stream: streamTable(name) })),
};

/** Idempotent (the registry is keyed by module). Called by `registerCommunityBoards()`. */
export function registerCommunityExports(): void {
  registerExportProvider(communityExportProvider);
}
