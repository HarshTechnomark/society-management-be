import { Amenity, Booking, GuardDevice, sequelize, type Society } from '../../src/models';
import { now } from '../../src/lib/clock';
import { nextNumber } from '../../src/utils/numberSequences';
import { createNode } from '../../src/modules/society-setup/society-setup.locations.service';
import { deviceTokenHash } from '../../src/modules/gate/gate.crypto';
import { seedAmenitiesFor } from '../../src/modules/amenities/amenities.seed';
import { newCheckInToken } from '../../src/modules/amenities/amenities.shared';
import { localToUtc, parseHm, todayIn, addDaysYmd } from '../../src/modules/amenities/amenities.time';
import type { BookingStatus } from '../../src/modules/amenities/amenities.constants';
import type { Ctx } from '../../src/types/context';
import { as, login, memberUser } from './access';
import { actx } from './amenities';
import { residentUser } from './residents';
import { makeBuilding, makeUnit, setupSociety } from './society-setup';

/** Part 18.3 test world: `amenityWorld` plus signed-in clients (admin, facility manager, accountant, owners, guard with a paired device) and the 7.5 seed. */
export type Client = ReturnType<typeof as>;
export interface OpsWorld {
  society: Society;
  sid: number;
  admin: Ctx;
  adminId: number;
  chair: Client;
  fm: Client;
  fmId: number;
  accountant: Client;
  guard: Client;
  /** The guard's session without the device cookie. */
  guardNoDevice: Client;
  guardId: number;
  deviceToken: string;
  units: { id: number; label: string }[];
  owners: { c: Client; userId: number; ctx: Ctx }[];
  amenity: Record<'hall' | 'gym' | 'pool' | 'court' | 'guest' | 'terrace', number>;
}

const NAMES = {
  hall: 'Clubhouse hall',
  gym: 'Gym',
  pool: 'Swimming pool',
  court: 'Badminton court',
  guest: 'Guest room',
  terrace: 'Terrace hall',
} as const;

export async function opsWorld(
  plan: 'STARTER' | 'STANDARD' | 'PREMIUM' = 'PREMIUM',
  o: { staff?: boolean } = { staff: true },
): Promise<OpsWorld> {
  const { society, c, user } = await setupSociety({ plan, name: `Ops CHS ${plan}` });
  const sid = society.id!;
  const a = await makeBuilding(c, { code: 'A' });
  const units = [
    await makeUnit(c, a.id, '101', 1),
    await makeUnit(c, a.id, '102', 1),
    await makeUnit(c, a.id, '201', 2),
  ];
  const admin = actx(society, user.id, { name: 'Chair' });
  await createNode(admin, sid, {
    parentId: null,
    nodeType: 'AREA',
    areaType: 'CLUBHOUSE',
    name: 'Clubhouse',
  });
  const owners = [];
  for (const [i, u] of units.entries()) {
    const r = await residentUser(society, u.id, { name: `Owner ${i + 1}` });
    owners.push({
      c: r.c,
      userId: r.user.id,
      ctx: actx(society, r.user.id, { unitIds: [u.id], name: `Owner ${i + 1}`, roleKey: 'owner' }),
    });
  }
  let fm: Client = c;
  let fmId = 0;
  let accountant: Client = c;
  let guard: Client = c;
  let guardNoDevice: Client = c;
  let guardId = 0;
  const deviceToken = `amenity-device-token-${sid}`.padEnd(43, 'x');
  if (o.staff !== false) {
    const f = await memberUser(society, 'facility_manager', { name: 'Facility Manager' });
    fm = as(await login(f));
    fmId = f.id;
    const acc = await memberUser(society, 'accountant', { name: 'Accountant' });
    accountant = as(await login(acc));
    const g = await memberUser(society, 'guard', { name: 'Pradeep Singh' });
    const gc = await login(g, { app: 'GATE', societyId: sid });
    guard = as({ ...gc, sa_gate_device: deviceToken }, 'GATE');
    guardNoDevice = as(gc, 'GATE');
    guardId = g.id;
    await GuardDevice.create({
      societyId: sid,
      name: 'Clubhouse tablet',
      deviceType: 'TABLET',
      gateNodeId: null,
      status: 'ACTIVE',
      pairingCodeHash: null,
      pairingCodeExpiresAt: null,
      deviceTokenHash: deviceTokenHash(deviceToken),
      pairedAt: new Date(),
      pairedFromIp: null,
      userAgent: null,
      appVersion: null,
      lastSeenAt: null,
      lastIp: null,
      offlineAlertedAt: null,
      guardPins: [],
      revokedAt: null,
      revokedBy: null,
      revokeReason: null,
      createdBy: null,
      updatedBy: null,
    } as never);
  }
  await seedAmenitiesFor(sid);
  const rows = await Amenity.findAll({ where: { societyId: sid } });
  const amenity = Object.fromEntries(
    Object.entries(NAMES).map(([k, name]) => [k, rows.find(r => r.name === name)!.id]),
  ) as OpsWorld['amenity'];
  return {
    society,
    sid,
    admin,
    adminId: user.id,
    chair: c,
    fm,
    fmId,
    accountant,
    guard,
    guardNoDevice,
    guardId,
    deviceToken,
    units: units.map(u => ({ id: u.id, label: u.label })),
    owners,
    amenity,
  };
}

/** Today (society local) plus `days`. */
export const dayIst = (days = 0): string => addDaysYmd(todayIn(now(), 'Asia/Kolkata'), days);
export const ist = (date: string, time: string): Date => localToUtc(date, parseHm(time), 'Asia/Kolkata')!;

/** Inserts a booking row directly (parts 18.1 / 18.2 own the create flow). */
export async function insertBooking(
  w: OpsWorld,
  key: keyof OpsWorld['amenity'],
  unitIdx: number | null,
  o: { date: string; start: string; end: string; status: BookingStatus } & Partial<Record<string, unknown>>,
): Promise<Booking> {
  const { date, start, end, status, ...rest } = o;
  const startAt = ist(date, start);
  const endAt = end === '24:00' ? ist(addDaysYmd(date, 1), '00:00') : ist(date, end);
  const unit = unitIdx === null ? null : w.units[unitIdx]!;
  return sequelize.transaction(async t =>
    Booking.create(
      {
        societyId: w.sid,
        bookingNo: await nextNumber(w.sid, 'BOOKING', { transaction: t }),
        amenityId: w.amenity[key],
        bookedFor: unit ? 'UNIT' : 'SOCIETY',
        unitId: unit?.id ?? null,
        bookedByUserId: unitIdx === null ? w.adminId : w.owners[unitIdx]!.userId,
        bookerRelation: unitIdx === null ? 'STAFF' : 'OWNER',
        headcount: 2,
        localDate: date,
        startAt,
        endAt,
        blockEndAt: endAt,
        slotLabel: `${start}–${end}`,
        isExclusive: key !== 'gym' && key !== 'pool',
        status,
        holdReason: status === 'HELD' ? 'PAYMENT' : null,
        holdExpiresAt: status === 'HELD' ? new Date(now().getTime() + 15 * 60_000) : null,
        pricingModel: 'FREE',
        paymentMode: 'NONE',
        priceSnapshot: {
          units: 1,
          unitLabel: 'slot',
          surchargePct: '0.0000',
          surchargeUnits: 0,
          cancellationTiers: [
            { minHoursBefore: 72, refundPct: '100.0000' },
            { minHoursBefore: 24, refundPct: '50.0000' },
            { minHoursBefore: 0, refundPct: '0.0000' },
          ],
          cancelCutoffMinutes: 360,
          gstEstimatePaise: 0,
        },
        checkInToken: status === 'CONFIRMED' || status === 'CHECKED_IN' ? newCheckInToken() : null,
        createdBy: null,
        updatedBy: null,
        ...rest,
      } as never,
      { transaction: t },
    ),
  );
}

/** Points `depositId` at a placeholder id with the FK checks off (module 13 rows are not needed: 18.2's `settleDeposit` is stubbed). */
export async function fakeDeposit(b: Booking, status: string, depositPaise = 500_000): Promise<Booking> {
  await sequelize.transaction(async t => {
    await sequelize.query('SET FOREIGN_KEY_CHECKS = 0', { transaction: t });
    await sequelize.query(
      'UPDATE bookings SET depositId = ?, depositStatus = ?, depositPaise = ? WHERE id = ?',
      {
        replacements: [900_000 + b.id, status, depositPaise, b.id],
        transaction: t,
      },
    );
    await sequelize.query('SET FOREIGN_KEY_CHECKS = 1', { transaction: t });
  });
  return (await Booking.findByPk(b.id))!;
}
