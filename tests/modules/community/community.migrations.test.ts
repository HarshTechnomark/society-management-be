import { afterAll, describe, expect, it } from 'vitest';
import { QueryTypes } from 'sequelize';
import { closeDb, sequelize } from '../../../src/models';

afterAll(closeDb);

const TABLES = [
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
];
const rows = <T extends object>(sql: string) => sequelize.query<T>(sql, { type: QueryTypes.SELECT });

describe('module 26 schema (7.1-7.10)', () => {
  it('ten tables, InnoDB, utf8mb4', async () => {
    const t = await rows<{ name: string; engine: string; coll: string }>(
      `SELECT TABLE_NAME AS name, ENGINE AS engine, TABLE_COLLATION AS coll FROM information_schema.TABLES
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${TABLES.map(x => `'${x}'`).join(',')})`,
    );
    expect(t.map(r => r.name).sort()).toEqual([...TABLES].sort());
    for (const r of t) {
      expect(r.engine).toBe('InnoDB');
      expect(r.coll).toMatch(/^utf8mb4/);
    }
  });

  it('FULLTEXT ngram search indexes and the unique keys the rules rely on', async () => {
    const idx = await rows<{ t: string; i: string; type: string; nonUnique: number }>(
      `SELECT TABLE_NAME AS t, INDEX_NAME AS i, INDEX_TYPE AS type, MIN(NON_UNIQUE) AS nonUnique FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${TABLES.map(x => `'${x}'`).join(',')})
       GROUP BY TABLE_NAME, INDEX_NAME, INDEX_TYPE`,
    );
    const find = (t: string, i: string) => idx.find(r => r.t === t && r.i === i);
    expect(find('posts', 'ft_posts_body')?.type).toBe('FULLTEXT');
    expect(find('marketplace_listings', 'ft_listings_text')?.type).toBe('FULLTEXT');
    expect(Number(find('post_reports', 'uq_pr_once')?.nonUnique)).toBe(0);
    expect(Number(find('groups', 'uq_groups_name')?.nonUnique)).toBe(0);
  });

  it('CHECK constraints are present (status enums, ledger keys, event rules)', async () => {
    const ck = (
      await rows<{ n: string }>(
        `SELECT CONSTRAINT_NAME AS n FROM information_schema.TABLE_CONSTRAINTS
         WHERE TABLE_SCHEMA = DATABASE() AND CONSTRAINT_TYPE = 'CHECK'`,
      )
    ).map(r => r.n);
    for (const n of [
      'ck_posts_status',
      'ck_posts_event',
      'ck_posts_pin',
      'ck_comments_body',
      'ck_reactions_key',
      'ck_reactions_target',
      'ck_pr_dedupe',
      'ck_pr_block',
      'ck_pr_sanction',
      'ck_pr_not_self',
      'ck_events_time',
      'ck_events_venue',
      'ck_events_fee',
      'ck_listings_price',
      'ck_lf_counterparty',
      'ck_gm_admin',
      'ck_groups_policy',
    ])
      expect(ck).toContain(n);
  });
});
