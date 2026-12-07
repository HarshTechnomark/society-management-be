import {
  Asset,
  Building,
  MaintenanceSchedule,
  Unit,
  UtilityMeter,
  UtilityReading,
  sequelize,
} from '../../models';
import { now } from '../../lib/clock';
import { demoSocietyId, type VendorsSeedReport } from './vendors.seed';
import { DEFAULT_TZ, todayIn } from './vendors.time';

/**
 * Part 21.5 demo data (7.11, Sky Heights only): DG run-hours meter DG-HRS-001 (on DG-001 when 21.4's asset seeder ran, else a COMMON meter) with its
 * 250 h meter schedule (inserted directly), and 12 billable water meters on Tower A flats with three month-end APPROVED readings. Idempotent.
 */
const monthEnds = (today: string, n: number): string[] => {
  const [y, m] = today.split('-').map(Number) as [number, number];
  return Array.from({ length: n }, (_, k) =>
    new Date(Date.UTC(y, m - 1 - (n - 1 - k), 0)).toISOString().slice(0, 10),
  );
};

export async function seedMeters(): Promise<VendorsSeedReport> {
  const report: VendorsSeedReport = { created: [], skipped: [] };
  const d = await demoSocietyId();
  if ('skipped' in d) return { created: [], skipped: [d.skipped] };
  const societyId = d.societyId;
  const today = todayIn(now(), DEFAULT_TZ);
  const at = now();
  await sequelize.transaction(async t => {
    // ---- DG run hours + 250 h schedule
    let dgMeter = await UtilityMeter.findOne({
      where: { societyId, meterCode: 'DG-HRS-001' },
      transaction: t,
    });
    const dg = await Asset.findOne({ where: { societyId, assetCode: 'DG-001' }, transaction: t });
    if (dgMeter) report.skipped.push('DG-HRS-001 exists');
    else {
      dgMeter = await UtilityMeter.create(
        {
          societyId,
          meterCode: 'DG-HRS-001',
          meterType: 'DG_RUN_HOURS',
          scope: dg ? 'ASSET' : 'COMMON',
          assetId: dg?.id ?? null,
          uom: 'HOURS',
          serialNo: 'KOEL-RH-77821',
          installedOn: '2023-06-01',
          initialReadingMilli: 1_000_000,
          createdBy: null,
          updatedBy: null,
        },
        { transaction: t },
      );
      let prev = null as UtilityReading | null;
      let value = 1_000_000;
      for (const date of monthEnds(today, 3)) {
        value += 60_000;
        prev = await UtilityReading.create(
          {
            societyId,
            meterId: dgMeter.id,
            readingDate: date,
            readAt: new Date(`${date}T04:30:00Z`),
            readingMilli: value,
            consumptionMilli: 60_000,
            previousReadingId: prev?.id ?? null,
            status: 'APPROVED',
            approvedAt: at,
            createdBy: null,
            updatedBy: null,
          },
          { transaction: t },
        );
      }
      await dgMeter.update(
        { lastReadingMilli: value, lastReadingDate: prev!.readingDate },
        { transaction: t },
      );
      report.created.push(`DG-HRS-001 (${dg ? 'on DG-001' : 'COMMON, DG-001 missing'}) with 3 readings`);
    }
    const title = 'DG 250 h service';
    if (await MaintenanceSchedule.findOne({ where: { societyId, title }, transaction: t }))
      report.skipped.push(`${title} exists`);
    else if (!dg) report.skipped.push(`${title}: DG-001 missing (a schedule needs an asset or a location)`);
    else {
      await MaintenanceSchedule.create(
        {
          societyId,
          title,
          assetId: dg.id,
          workType: 'PREVENTIVE',
          triggerType: 'METER',
          startDate: '2026-04-01',
          leadDays: 3,
          meterId: dgMeter.id,
          meterIntervalMilli: 250_000,
          earlyWarningMilli: 25_000,
          lastServiceMeterMilli: 1_000_000,
          priority: 'P2',
          instructions: 'Change engine oil and filters; check coolant and battery.',
          createdBy: null,
          updatedBy: null,
        } as never,
        { transaction: t },
      );
      report.created.push(`${title} (target 1,250 h)`);
    }

    // ---- 12 Tower A water meters with three months of APPROVED readings
    const tower = await Building.findOne({ where: { societyId, code: 'A' }, transaction: t });
    if (!tower) {
      report.skipped.push('Tower A missing');
      return;
    }
    const flats = await Unit.findAll({
      where: { societyId, buildingId: tower.id, status: 'ACTIVE', unitType: 'FLAT' },
      order: [
        ['floor', 'ASC'],
        ['positionOnFloor', 'ASC'],
      ],
      limit: 12,
      transaction: t,
    });
    let n = 0;
    for (const [i, u] of flats.entries()) {
      const meterCode = `WM-${u.label}`
        .toUpperCase()
        .replace(/[^A-Z0-9-]/g, '-')
        .slice(0, 30);
      if (await UtilityMeter.findOne({ where: { societyId, meterCode }, transaction: t })) {
        report.skipped.push(`${meterCode} exists`);
        continue;
      }
      if (
        await UtilityMeter.findOne({
          where: { societyId, unitId: u.id, meterType: 'WATER', isBillable: true, status: 'ACTIVE' },
          transaction: t,
        })
      ) {
        report.skipped.push(`${u.label} already has a billable water meter`);
        continue;
      }
      const m = await UtilityMeter.create(
        {
          societyId,
          meterCode,
          meterType: 'WATER',
          scope: 'UNIT',
          unitId: u.id,
          uom: 'KL',
          isBillable: true,
          serialNo: `AQ-${String(40_100 + i)}`,
          installedOn: '2025-04-01',
          initialReadingMilli: 100_000 + i * 7_000,
          createdBy: null,
          updatedBy: null,
        },
        { transaction: t },
      );
      let value = Number(m.initialReadingMilli);
      let prev = null as UtilityReading | null;
      for (const [k, date] of monthEnds(today, 3).entries()) {
        const consumption = 12_000 + ((i * 1_700 + k * 900) % 9_000); // 12–21 KL a month
        value += consumption;
        prev = await UtilityReading.create(
          {
            societyId,
            meterId: m.id,
            readingDate: date,
            readAt: new Date(`${date}T04:30:00Z`),
            readingMilli: value,
            consumptionMilli: consumption,
            previousReadingId: prev?.id ?? null,
            status: 'APPROVED',
            approvedAt: at,
            createdBy: null,
            updatedBy: null,
          },
          { transaction: t },
        );
      }
      await m.update({ lastReadingMilli: value, lastReadingDate: prev!.readingDate }, { transaction: t });
      n++;
    }
    if (n) report.created.push(`${n} Tower A water meters with 3 months of APPROVED readings`);
  });
  return report;
}
