import { vi } from 'vitest';
import { ParkingSlot, SlotAllotment, Vehicle, sequelize } from '../../../src/models';
import type { VehicleClass } from '../../../src/modules/parking/parking.constants';
import { allotmentDto } from '../../../src/modules/parking/parking.dto';
import { lifecycle } from '../../../src/modules/parking/parking.lifecycle';
import { settings } from '../../../src/modules/society-setup/society-setup.public';
import { systemCtx } from '../../../src/types/context';

/** Fixtures of part 19.4 tests: rows straight into the tables (19.1 / 19.2 routes are other parts). */
let plate = 1000;

export async function slot(
  societyId: number,
  slotCode: string,
  o: { vehicleClass?: VehicleClass; slotUsage?: 'RESIDENT' | 'GUEST'; ev?: boolean; status?: string } = {},
): Promise<ParkingSlot> {
  return ParkingSlot.create({
    societyId,
    slotCode,
    structureType: 'BASEMENT',
    vehicleClass: o.vehicleClass ?? 'FOUR_WHEELER',
    slotUsage: o.slotUsage ?? 'RESIDENT',
    isCovered: true,
    isEvCharging: !!o.ev,
    evChargerType: o.ev ? 'AC_TYPE2' : null,
    evRatedKw: o.ev ? '7.4' : null,
    status: (o.status ?? 'ACTIVE') as never,
    createdBy: null,
    updatedBy: null,
  } as never);
}

export async function vehicle(
  societyId: number,
  unitId: number,
  vehicleClass: VehicleClass = 'FOUR_WHEELER',
) {
  const n = ++plate;
  return Vehicle.create({
    societyId,
    unitId,
    regNo: `MH12AB${n}`,
    regNoDisplay: `MH 12 AB ${n}`,
    plateFormat: 'STANDARD',
    vehicleClass,
    status: 'ACTIVE',
    createdBy: null,
    updatedBy: null,
  } as never);
}

/** An ACTIVE holder allotment from `fromDate` (open-ended). */
export async function holderAllotment(
  societyId: number,
  slotId: number,
  unitId: number,
  fromDate = '2026-01-01',
) {
  return SlotAllotment.create({
    societyId,
    slotId,
    unitId,
    tenure: 'SOCIETY_ALLOTTED',
    source: 'ADMIN',
    status: 'ACTIVE',
    fromDate,
    createdBy: null,
    updatedBy: null,
  } as never);
}

/** Simulates part 19.1's `lifecycle.createHolderAllotment` (insert + DTO) and records the inputs. */
export function stubCreateHolderAllotment() {
  return vi.spyOn(lifecycle, 'createHolderAllotment').mockImplementation(async (ctx, input, t) => {
    const a = await SlotAllotment.create(
      {
        societyId: ctx.society!.id,
        slotId: input.slotId,
        unitId: input.unitId,
        tenure: input.tenure,
        source: input.source,
        status: input.fromDate > '2026-11-16' ? 'SCHEDULED' : 'ACTIVE',
        fromDate: input.fromDate,
        createdBy: ctx.user?.id ?? null,
        updatedBy: ctx.user?.id ?? null,
      } as never,
      { transaction: t },
    );
    return { allotment: await allotmentDto(ctx.society!.id, a, t), invoices: [] };
  });
}

export async function setParkingSetting(societyId: number, key: string, value: unknown): Promise<void> {
  const ctx = {
    ...systemCtx('t'),
    society: { id: societyId, name: '', status: 'ACTIVE', timezone: 'Asia/Kolkata', planKey: '' },
  };
  await sequelize.transaction(t => settings.set(ctx, societyId, key, value as never, t));
}
