import { beforeAll, describe, expect, it } from 'vitest';
import type { Society } from '../../../src/models';
import { resetReaders } from '../../../src/modules/reports/reports.readers';
import { reportDefinition, type ReadInput } from '../../../src/modules/reports/reports.registry';
import { OPS_DEFINITIONS } from '../../../src/modules/reports/reports.ops.definitions';
import { SECURITY_DEFINITIONS } from '../../../src/modules/reports/reports.security.definitions';
import { resetOpsLookups, type ViewReadResult } from '../../../src/modules/reports/reports.ops.shared';
import { makeBuilding, makeUnit, resetSetup, setupSociety } from '../../helpers/society-setup';
import { sctx } from '../../helpers/staff';

/**
 * Part 24.3 against the REAL 5.4 readers (pool DB): every definition's arguments are accepted by its owner function, an empty society gives
 * empty but well-formed results, and one society never sees another's units (tenant isolation of `ops.residents_occupancy`).
 */

let a: { society: Society; buildingIds: number[]; unitIds: number[] };
let b: { society: Society };

const input = (society: Society, o: Partial<ReadInput> = {}): ReadInput => ({
  ctx: sctx(society, 1),
  societyId: society.id!,
  params: {},
  dates: { from: '2026-10-01', to: '2026-10-31', asOf: '2026-11-01' },
  page: 1,
  limit: 20,
  sortBy: null,
  sortDir: 'ASC',
  piiClass: 'masked',
  deadlineMs: 20_000,
  ...o,
});

beforeAll(async () => {
  await resetSetup();
  resetReaders();
  resetOpsLookups();
  const s = await setupSociety({ plan: 'PREMIUM' });
  const t1 = await makeBuilding(s.c, { code: 'A', name: 'Tower A' });
  const t2 = await makeBuilding(s.c, { code: 'B', name: 'Tower B' });
  const u = [
    await makeUnit(s.c, t1.id, '101', 1),
    await makeUnit(s.c, t1.id, '102', 1),
    await makeUnit(s.c, t2.id, '101', 1),
  ];
  a = { society: s.society, buildingIds: [t1.id, t2.id], unitIds: u.map(x => x.id) };
  b = { society: (await setupSociety({ plan: 'PREMIUM' })).society };
}, 180_000);

describe('real readers', () => {
  it('every ops / security definition runs against its owner function on an almost empty society', async () => {
    for (const d of [...OPS_DEFINITIONS, ...SECURITY_DEFINITIONS]) {
      const res = await d.read(
        input(a.society, d.key === 'ops.staff_attendance' ? { params: { month: '2026-10' } } : {}),
      );
      expect(Array.isArray(res.rows), d.key).toBe(true);
      expect(typeof res.total, d.key).toBe('number');
      for (const row of res.rows)
        for (const c of (res as ViewReadResult).columns ?? d.columns)
          expect(row, `${d.key}.${c.key}`).toHaveProperty(c.key);
    }
  });

  it('helpdesk views other than summary run against module 15', async () => {
    for (const view of ['monthly', 'recurring', 'assignees'])
      expect(
        (
          (await reportDefinition('ops.helpdesk_sla')!.read(
            input(a.society, { params: { view } }),
          )) as ViewReadResult
        ).columns?.length,
      ).toBeGreaterThan(0);
  });

  it('ops.residents_occupancy: own units per building, all vacant; another society sees none of them', async () => {
    const d = reportDefinition('ops.residents_occupancy')!;
    const res = await d.read(input(a.society));
    expect(res.rows).toEqual([
      {
        buildingId: a.buildingIds[0],
        buildingName: 'Tower A',
        units: 2,
        ownerOccupied: 0,
        rented: 0,
        vacant: 2,
        occupancyPct: '0.0',
      },
      {
        buildingId: a.buildingIds[1],
        buildingName: 'Tower B',
        units: 1,
        ownerOccupied: 0,
        rented: 0,
        vacant: 1,
        occupancyPct: '0.0',
      },
    ]);
    expect(res.totals).toMatchObject({ units: 3, vacant: 3 });
    const scoped = await d.read(input(a.society, { params: { buildingId: a.buildingIds[1] } }));
    expect(scoped.rows.map(r => r.buildingId)).toEqual([a.buildingIds[1]]);
    const other = await d.read(input(b.society));
    expect(other).toMatchObject({ rows: [], total: 0, totals: { units: 0, occupancyPct: null } });
    // a building id of society A given to society B's run finds nothing
    expect((await d.read(input(b.society, { params: { buildingId: a.buildingIds[0] } }))).rows).toEqual([]);
  });

  it('ops.parking_occupancy on a society without slots: class rows and GUEST with null percentages', async () => {
    const res = await reportDefinition('ops.parking_occupancy')!.read(input(a.society));
    expect(res.rows.map(r => r.slotType)).toEqual(['FOUR_WHEELER', 'GUEST', 'TWO_WHEELER']);
    expect(res.rows.every(r => r.occupancyPct === null)).toBe(true);
    expect(res.totals).toMatchObject({ slotsTotal: 0, occupancyPct: null });
  });
});
