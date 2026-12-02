import { ParkingSlot, Vehicle } from '../../../src/models';
import { createNode } from '../../../src/modules/society-setup/society-setup.locations.service';
import { createWalkIn } from '../../../src/modules/gate/gate.visitors.core';
import { gateTx } from '../../../src/modules/gate/gate.shared';
import type { GateSite, WalkInResult } from '../../../src/modules/gate/gate.types';
import type { Ctx } from '../../../src/types/context';
import { as, login, memberUser } from '../../helpers/access';
import { ceid, gateDeviceRow, gateFile } from '../../helpers/gate';
import { parkingWorld, pctx, type ParkingWorld } from '../../helpers/parking';

/**
 * Part 19.3 test world (shared by `parking.violations.test.ts` and `parking.guest.test.ts`): `parkingWorld(plan)` plus resident slots B1-001…003,
 * guest slots G-01, G-02 (four-wheeler) and G-03 (two-wheeler), an ACTIVE car `MH12AB1234` of A-102, a guard signed in to the GATE app with a
 * paired device at "Main Gate", and a helper that walks a visitor in through module 17 (entry INSIDE).
 */
export interface Part3World extends ParkingWorld {
  slots: Record<string, ParkingSlot>;
  carA102: Vehicle;
  guardId: number;
  guardCtx: Ctx;
  guard: ReturnType<typeof as>;
  site: GateSite;
  walkIn(o?: {
    unitId?: number;
    vehicleNumber?: string | null;
    guestParking?: { slotId?: number; hours?: number };
  }): Promise<number>;
}

const slot = (sid: number, slotCode: string, slotUsage: string, vehicleClass = 'FOUR_WHEELER') =>
  ParkingSlot.create({
    societyId: sid,
    slotCode,
    structureType: slotUsage === 'GUEST' ? 'OPEN' : 'BASEMENT',
    vehicleClass,
    slotUsage,
    isCovered: slotUsage !== 'GUEST',
    createdBy: null,
    updatedBy: null,
  } as never);

export const vehicleRow = (sid: number, unitId: number, regNo: string, o: Record<string, unknown> = {}) =>
  Vehicle.create({
    societyId: sid,
    unitId,
    regNo,
    regNoDisplay: regNo,
    plateFormat: 'STANDARD',
    vehicleClass: 'FOUR_WHEELER',
    status: 'ACTIVE',
    createdBy: null,
    updatedBy: null,
    ...o,
  } as never);

export async function part3World(plan: 'STARTER' | 'STANDARD' | 'PREMIUM' = 'PREMIUM'): Promise<Part3World> {
  const w = await parkingWorld(plan);
  const sid = w.sid;
  const slots: Record<string, ParkingSlot> = {};
  for (const code of ['B1-001', 'B1-002', 'B1-003']) slots[code] = await slot(sid, code, 'RESIDENT');
  slots['G-01'] = await slot(sid, 'G-01', 'GUEST');
  slots['G-02'] = await slot(sid, 'G-02', 'GUEST');
  slots['G-03'] = await slot(sid, 'G-03', 'GUEST', 'TWO_WHEELER');
  const carA102 = await vehicleRow(sid, w.units[1]!.id, 'MH12AB1234');
  const gateNode = await createNode(w.admin, sid, {
    parentId: null,
    nodeType: 'AREA',
    areaType: 'GATE',
    name: 'Main Gate',
  });
  const guardUser = await memberUser(w.society, 'guard', { name: 'Guard One' });
  const { device, token } = await gateDeviceRow(sid, { gateNodeId: gateNode.id });
  const cookies = await login(guardUser, { app: 'GATE', societyId: sid });
  const guard = as({ ...cookies, sa_gate_device: token }, 'GATE');
  const guardCtx = pctx(w.society, guardUser.id, { name: 'Guard One', roleKey: 'guard' });
  const site: GateSite = { deviceId: device.id, gateNodeId: gateNode.id };
  let n = 0;
  const walkIn: Part3World['walkIn'] = async (o = {}) => {
    n += 1;
    const r = (await gateTx(t =>
      createWalkIn(
        guardCtx,
        site,
        {
          clientEventId: ceid(),
          visitorType: 'GUEST',
          name: `Guest ${n}`,
          mobile: `98123${String(40000 + n).padStart(5, '0')}`,
          unitIds: [o.unitId ?? w.units[0]!.id],
          admitMode: 'PHONE_APPROVED',
          decidedByName: 'Owner',
          vehicleNumber: o.vehicleNumber === undefined ? null : o.vehicleNumber,
          photoFileId: gateFile(sid, guardUser.id),
          ...(o.guestParking ? { guestParking: o.guestParking } : {}),
        } as never,
        t,
      ),
    )) as WalkInResult;
    return r.entries[0]!.id;
  };
  return { ...w, slots, carA102, guardId: guardUser.id, guardCtx, guard, site, walkIn };
}
