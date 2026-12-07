import { sequelize } from '../../models';
import { registerPurgeHandler } from '../societies/societies.purge';
import { PURGE_ORDER, PURGE_SESSION_VAR } from './governance.constants';

/**
 * Module 05 purge handler of module 22 (13.4). Order 220 (README D21): runs before modules 14, 10, 09, 08 whose rows our FKs reference.
 * Not financial: every row is deleted. Children first, self references cleared first. One transaction pins the connection so the
 * `@governance_purge = 1` session flag lets the delete triggers (`trg_pv_no_delete`, `trg_ev_no_delete`) pass.
 */
const CLEAR: string[] = [
  'UPDATE election_votes SET onBehalfOfVoterId = NULL, proxyHolderVoterId = NULL WHERE societyId = :societyId',
  'UPDATE poll_votes SET onBehalfOfVoterId = NULL, proxyHolderVoterId = NULL WHERE societyId = :societyId',
  'UPDATE resolutions SET pollId = NULL, proposerAttendeeId = NULL, seconderAttendeeId = NULL WHERE societyId = :societyId',
  'UPDATE meeting_attendees SET proxyHolderAttendeeId = NULL WHERE societyId = :societyId',
  'UPDATE agenda_items SET parentItemId = NULL WHERE societyId = :societyId',
  'UPDATE meetings SET parentMeetingId = NULL WHERE societyId = :societyId',
];
export const PURGE_TABLES = [
  'election_candidates',
  'election_votes',
  'elections',
  'resolutions',
  'poll_votes',
  'poll_options',
  'polls',
  'agenda_items',
  'meeting_attendees',
  'meetings',
];

export async function purgeGovernance(societyId: number): Promise<{ deleted: number; anonymised: number }> {
  return sequelize.transaction(async t => {
    await sequelize.query(`SET ${PURGE_SESSION_VAR} = 1`, { transaction: t });
    try {
      for (const sql of CLEAR) await sequelize.query(sql, { replacements: { societyId }, transaction: t });
      let deleted = 0;
      for (const table of PURGE_TABLES) {
        const [, meta] = await sequelize.query(`DELETE FROM ${table} WHERE societyId = :societyId`, {
          replacements: { societyId },
          transaction: t,
        });
        deleted += Number((meta as { affectedRows?: number })?.affectedRows ?? 0);
      }
      return { deleted, anonymised: 0 };
    } finally {
      await sequelize.query(`SET ${PURGE_SESSION_VAR} = NULL`, { transaction: t });
    }
  });
}

/** Idempotent (the registry is keyed by module). Called by `registerGovernance()`. */
export function registerGovernancePurge(): void {
  registerPurgeHandler({
    module: 'governance',
    order: PURGE_ORDER,
    tables: PURGE_TABLES,
    purge: purgeGovernance,
  });
}
