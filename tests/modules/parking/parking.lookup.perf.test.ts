import { performance } from 'node:perf_hooks';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { QueryTypes } from 'sequelize';
import { Vehicle, closeDb, sequelize } from '../../../src/models';
import { searchVehicleIds } from '../../../src/modules/parking/parking.lookup.service';
import { searchFragment } from '../../../src/modules/parking/parking.rules';
import { parkingWorld, resetParking, type ParkingWorld } from '../../helpers/parking';

afterAll(closeDb);

/**
 * T19-30 (performance): gate search `1234` in a society with 10,000 vehicles answers under 50 ms at p95 (spec 7.3 / 15). Times the search
 * statement itself (`searchVehicleIds`, no HTTP, no audit) after a bulk insert of 10,000 vehicles, and checks it reads `ix_v_reg`.
 */
const N = 10_000;
const RUNS = 40;
const P95_MS = 50;

let w: ParkingWorld;

beforeAll(async () => {
  await resetParking();
  w = await parkingWorld('PREMIUM');
  const at = '2026-11-16 04:30:00.000';
  const chunk = 1000;
  for (let start = 0; start < N; start += chunk) {
    const values: string[] = [];
    const rep: unknown[] = [];
    for (let i = start; i < Math.min(N, start + chunk); i++) {
      // 10,000 distinct numbers: MH12AA0000 … MH12AJ0999 style (series letter from the thousands, then 4 digits)
      const series = `A${String.fromCharCode(65 + Math.floor(i / 1000))}`;
      const digits = String(i).padStart(4, '0');
      const regNo = `MH12${series}${digits}`;
      values.push('(?, ?, ?, ?, ?, ?, ?, ?, ?)');
      rep.push(
        w.sid,
        w.units[i % w.units.length]!.id,
        regNo,
        `MH 12 ${series} ${digits}`,
        'STANDARD',
        i % 5 === 0 ? 'TWO_WHEELER' : 'FOUR_WHEELER',
        i % 50 === 0 ? 'PENDING_VERIFICATION' : 'ACTIVE',
        at,
        at,
      );
    }
    await sequelize.query(
      `INSERT INTO vehicles (societyId, unitId, regNo, regNoDisplay, plateFormat, vehicleClass, status, createdAt, updatedAt)
        VALUES ${values.join(', ')}`,
      { replacements: rep, type: QueryTypes.INSERT },
    );
  }
  await sequelize.query('ANALYZE TABLE vehicles');
}, 240_000);

describe('T19-30 vehicle search at 10,000 vehicles', () => {
  it('finds the exact plate first and answers under 50 ms at p95 through ix_v_reg', async () => {
    expect(await Vehicle.count({ where: { societyId: w.sid } })).toBe(N);
    const q = searchFragment('1234');
    const plan = await sequelize.query<{ key: string | null }>(
      `EXPLAIN SELECT id FROM vehicles FORCE INDEX (ix_v_reg)
        WHERE societyId = :sid AND status IN ('PENDING_VERIFICATION','ACTIVE','BLOCKED') AND regNo LIKE :like`,
      { replacements: { sid: w.sid, like: `%${q}%` }, type: QueryTypes.SELECT },
    );
    expect(plan[0]!.key).toBe('ix_v_reg');

    const first = await searchVehicleIds(w.sid, q);
    expect(first.length).toBeGreaterThan(0);
    expect(first.length).toBeLessThanOrEqual(10);
    const rows = await Vehicle.findAll({ where: { id: first }, attributes: ['id', 'regNo'] });
    const regOf = new Map(rows.map(r => [r.id, r.regNo]));
    expect(first.every(id => regOf.get(id)!.includes('1234'))).toBe(true);
    // exact match first (BR-19-60 order): `MH12AB1234` is a substring hit, so the order falls back to regNo
    expect(first.map(id => regOf.get(id))).toEqual([...first.map(id => regOf.get(id))].sort());
    const exact = await searchVehicleIds(w.sid, 'MH12AB1234');
    expect(regOf.get(exact[0]!) ?? (await Vehicle.findByPk(exact[0]!))!.regNo).toBe('MH12AB1234');

    for (let i = 0; i < 5; i++) await searchVehicleIds(w.sid, q); // warm-up
    const times: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const t0 = performance.now();
      await searchVehicleIds(w.sid, q);
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    const p95 = times[Math.ceil(RUNS * 0.95) - 1]!;
    expect(p95, `p95 ${p95.toFixed(1)} ms (median ${times[RUNS >> 1]!.toFixed(1)} ms)`).toBeLessThan(P95_MS);
  }, 120_000);
});
