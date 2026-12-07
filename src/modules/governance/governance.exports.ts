import { QueryTypes } from 'sequelize';
import { sequelize } from '../../models';
import { registerExportProvider, type ExportProvider } from '../societies/societies.exports';

/**
 * Module 05 export provider of module 22 (13.4): the ten tables in `id` order, 200 rows at a time. Generated keys are left out. Roll tables
 * export state and flat only (no person, no cast time, no choice); `poll_votes.choiceOptionIds` is never exported.
 */
const BATCH = 200;

export const GOVERNANCE_TABLES = [
  'meetings',
  'meeting_attendees',
  'agenda_items',
  'resolutions',
  'polls',
  'poll_options',
  'poll_votes',
  'elections',
  'election_votes',
  'election_candidates',
] as const;
type GovernanceTable = (typeof GOVERNANCE_TABLES)[number];

const ROLL_KEEP = [
  'id',
  'societyId',
  'voterKey',
  'unitId',
  'eligibleAs',
  'state',
  'ineligibleReason',
  'createdAt',
];
export const EXPORT_DROP: Partial<Record<GovernanceTable, string[]>> = {
  meeting_attendees: ['quorumUnitKey'],
  agenda_items: ['activeSeqKey'],
  polls: ['attachedKey'],
  elections: ['activeKey'],
  election_candidates: ['activeKey'],
};
const ROLL: Partial<Record<GovernanceTable, string>> = { poll_votes: 'pollId', election_votes: 'electionId' };

export function exportRow(table: GovernanceTable, row: Record<string, unknown>): Record<string, unknown> {
  const parent = ROLL[table];
  if (parent) return Object.fromEntries([...ROLL_KEEP, parent].filter(k => k in row).map(k => [k, row[k]]));
  const out = { ...row };
  for (const c of EXPORT_DROP[table] ?? []) delete out[c];
  return out;
}

function streamTable(table: GovernanceTable) {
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

export const governanceExportProvider: ExportProvider = {
  module: 'governance',
  tables: GOVERNANCE_TABLES.map(name => ({ name, file: `${name}.csv`, stream: streamTable(name) })),
};

/** Idempotent (the registry is keyed by module). Called by `registerGovernance()`. */
export function registerGovernanceExports(): void {
  registerExportProvider(governanceExportProvider);
}
