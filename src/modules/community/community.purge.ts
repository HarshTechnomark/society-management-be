import { QueryTypes } from 'sequelize';
import { sequelize } from '../../models';
import { registerPurgeHandler } from '../societies/societies.purge';
import { communityPorts } from './community.ports';

/**
 * Module 05 purge handler of module 26 (13.4), order 190: children before parents, in the order of section 13.4. Not financial (fee
 * invoices live in module 11). Photo files of posts, listings and lost and found items go with `deleteForRetention` after the commit.
 */
export const PURGE_ORDER = 190;
export const PURGE_TABLES = [
  'post_reactions',
  'post_reports',
  'post_comments',
  'event_rsvps',
  'group_members',
  'posts',
  'marketplace_listings',
  'lost_found_items',
  'events',
  'groups',
];

export async function purgeCommunity(societyId: number): Promise<{ deleted: number; anonymised: number }> {
  const files: number[] = [];
  for (const table of ['posts', 'marketplace_listings', 'lost_found_items']) {
    const rows = await sequelize.query<{ photoFileIds: unknown }>(
      `SELECT photoFileIds FROM ${table} WHERE societyId = :societyId`,
      { replacements: { societyId }, type: QueryTypes.SELECT },
    );
    for (const r of rows) {
      const v = typeof r.photoFileIds === 'string' ? JSON.parse(r.photoFileIds) : r.photoFileIds;
      if (Array.isArray(v)) files.push(...v.map(Number));
    }
  }
  const deleted = await sequelize.transaction(async t => {
    await sequelize.query('UPDATE post_reports SET sourceReportId = NULL WHERE societyId = :societyId', {
      replacements: { societyId },
      transaction: t,
    });
    await sequelize.query('UPDATE post_comments SET parentCommentId = NULL WHERE societyId = :societyId', {
      replacements: { societyId },
      transaction: t,
    });
    let n = 0;
    for (const table of PURGE_TABLES) {
      const [, meta] = await sequelize.query(`DELETE FROM \`${table}\` WHERE societyId = :societyId`, {
        replacements: { societyId },
        transaction: t,
      });
      n += Number((meta as { affectedRows?: number })?.affectedRows ?? 0);
    }
    return n;
  });
  if (files.length) await communityPorts().files.deleteForRetention(files);
  return { deleted, anonymised: 0 };
}

/** Idempotent (the registry is keyed by module). Called by `registerCommunityBoards()`. */
export function registerCommunityPurge(): void {
  registerPurgeHandler({
    module: 'community',
    order: PURGE_ORDER,
    tables: PURGE_TABLES,
    purge: purgeCommunity,
  });
}
