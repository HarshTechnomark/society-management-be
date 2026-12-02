import { beforeAll, describe, expect, it } from 'vitest';
import { Amenity, ApprovalRequest, Booking, sequelize } from '../../../src/models';
import { metaFor } from '../../../src/modules/communication/communication.registry';
import { getHandlers } from '../../../src/modules/approvals/approvals.registry';
import { NOTIFY, ERR } from '../../../src/modules/amenities/amenities.constants';
import {
  AMENITY_TABLES,
  amenitiesExportProvider,
  exportRow,
} from '../../../src/modules/amenities/amenities.exports';
import { AMENITY_TEMPLATES } from '../../../src/modules/amenities/amenities.notify.templates';
import { PURGE_TABLES, purgeAmenities } from '../../../src/modules/amenities/amenities.purge';
import { bookings, registerAmenities } from '../../../src/modules/amenities/amenities.public';
import { unitHasActiveBookings } from '../../../src/modules/amenities/amenities.hooks';
import { isExclusiveSlotDup } from '../../../src/modules/amenities/amenities.rules';
import { seedAmenitiesFor } from '../../../src/modules/amenities/amenities.seed';
import {
  amenitySettings,
  limitCounts,
  loadAmenity,
  lockAmenity,
  occupancyOf,
  amenityTx,
} from '../../../src/modules/amenities/amenities.shared';
import { acount, amenityWorld, resetAmenities, type AmenityWorld } from '../../helpers/amenities';

let w: AmenityWorld;
let other: AmenityWorld;
beforeAll(async () => {
  await resetAmenities();
  w = await amenityWorld('PREMIUM');
  other = await amenityWorld('STANDARD');
}, 180_000);

const code = async (p: Promise<unknown>): Promise<string | undefined> => {
  try {
    await p;
  } catch (e) {
    return (
      (e as { code?: string; original?: { code?: string } }).code ??
      (e as { original?: { code?: string } }).original?.code
    );
  }
  return undefined;
};

describe('registerAmenities and the module 05/14/16 contract', () => {
  it('is idempotent and registers the 12 templates (en-IN and hi-IN) and the BOOKING approval type', () => {
    registerAmenities();
    registerAmenities();
    expect(AMENITY_TEMPLATES).toHaveLength(12);
    for (const key of Object.values(NOTIFY)) {
      const m = metaFor(key);
      expect(m?.module).toBe('18');
      expect(Object.keys(m!.text)).toEqual(expect.arrayContaining(['en-IN', 'hi-IN']));
    }
    const h = getHandlers('BOOKING')!;
    const d = h.describe({
      id: 1,
      entityId: 77,
      payload: {
        amenityName: 'Clubhouse hall',
        unitLabel: 'A-101',
        ownerName: 'Riya',
        localDate: '2026-11-16',
        slotLabel: '18:00–22:00',
        purpose: 'Diwali',
        feePaise: 300_000,
      },
    } as never) as { facts: { label: string; value: string }[]; link: string };
    expect(d.facts.map(f => f.label)).toEqual(['Amenity', 'Unit', 'Date and slot', 'Purpose', 'Charge']);
    expect(d.facts[1]!.value).toBe('A-101 (Riya)');
    expect(d.facts[4]!.value).toBe('₹3,000');
    expect(d.link).toBe('/amenities/bookings/77');
  });

  it('exports drop the check-in token and generated keys', () => {
    expect(amenitiesExportProvider.tables.map(t => t.name)).toEqual([...AMENITY_TABLES]);
    expect(
      exportRow('bookings', { id: 1, checkInToken: 'X', exclusiveSlotKey: 1, status: 'CONFIRMED' }),
    ).toEqual({ id: 1, status: 'CONFIRMED' });
    expect(exportRow('amenities', { id: 1, activeNameKey: 'gym', name: 'Gym' })).toEqual({
      id: 1,
      name: 'Gym',
    });
  });

  it('settings come from module 08 with the section 16 defaults', async () => {
    const s = await amenitySettings(w.sid);
    expect(s).toMatchObject({
      paymentHoldMinutes: 15,
      approvedPaymentHoldHours: 24,
      maxWaitlistPerUnit: 5,
      checkInEarlyMinutes: 30,
      duesBlockEnabled: false,
      duesBlockAbovePaise: 500_000,
    });
  });
});

describe('7.5 seed, tables and readers', () => {
  it('seeds six valid amenities and nine bookings, two sent to module 14 as PENDING requests', async () => {
    const r = await seedAmenitiesFor(w.sid);
    expect(r.skipped).toEqual([]);
    expect(r.created).toEqual(['6 amenities', '9 bookings']);
    expect(await acount('amenities', w.sid)).toBe(6);
    expect(await acount('amenity_rules', w.sid)).toBe(6);
    const pending = await Booking.findAll({ where: { societyId: w.sid, status: 'PENDING_APPROVAL' } });
    expect(pending).toHaveLength(2);
    for (const b of pending) {
      const req = await ApprovalRequest.findByPk(b.approvalRequestId!);
      expect(req).toMatchObject({
        type: 'BOOKING',
        entityType: 'booking',
        entityId: b.id,
        status: 'PENDING',
      });
    }
    expect(pending.map(b => b.bookingNo).every(n => /^BKG\/\d{4}-\d{2}\/\d{6}$/.test(n))).toBe(true);
    const confirmed = await Booking.findAll({ where: { societyId: w.sid, status: 'CONFIRMED' } });
    expect(confirmed.every(b => /^[A-Z2-7]{32}$/.test(b.checkInToken ?? ''))).toBe(true);
    expect((await seedAmenitiesFor(w.sid)).skipped).toEqual(['society already has amenities']);
  });

  it('BR-18-1: names are unique case-insensitively among non-deleted amenities', async () => {
    const gym = (await Amenity.findOne({ where: { societyId: w.sid, name: 'Gym' } }))!;
    const copy = {
      ...gym.get({ plain: true }),
      id: undefined,
      name: 'GYM',
      createdAt: undefined,
      updatedAt: undefined,
    } as never;
    expect(await code(Amenity.create(copy))).toBe('ER_DUP_ENTRY');
    const del = await Amenity.create({
      ...gym.get({ plain: true }),
      id: undefined,
      name: 'Old court',
      createdAt: undefined,
      updatedAt: undefined,
    } as never);
    await del.destroy();
    expect(
      (
        await Amenity.create({
          ...gym.get({ plain: true }),
          id: undefined,
          name: 'old COURT',
          createdAt: undefined,
          updatedAt: undefined,
        } as never)
      ).id,
    ).toBeGreaterThan(0);
  });

  it('BR-18-23: the generated key refuses a second active exclusive booking with the same start; a cancelled one does not block', async () => {
    const hall = (await Amenity.findOne({ where: { societyId: w.sid, name: 'Clubhouse hall' } }))!;
    const first = (await Booking.findOne({ where: { societyId: w.sid, amenityId: hall.id } }))!;
    const plain = {
      ...first.get({ plain: true }),
      id: undefined,
      approvalRequestId: null,
      createdAt: undefined,
      updatedAt: undefined,
    };
    let caught: unknown = null;
    try {
      await Booking.create({ ...plain, bookingNo: 'BKG/2026-27/900001', status: 'CONFIRMED' } as never);
    } catch (e) {
      caught = e;
    }
    expect(isExclusiveSlotDup(caught)).toBe(true);
    const ok = await Booking.create({
      ...plain,
      bookingNo: 'BKG/2026-27/900002',
      status: 'CANCELLED',
    } as never);
    expect(ok.id).toBeGreaterThan(0);
    // ck_bookings_hold: HELD needs a reason and an expiry
    expect(
      await code(
        Booking.create({
          ...plain,
          bookingNo: 'BKG/2026-27/900003',
          status: 'HELD',
          startAt: new Date(first.startAt.getTime() + 86_400_000),
          endAt: new Date(first.endAt.getTime() + 86_400_000),
          blockEndAt: new Date(first.blockEndAt.getTime() + 86_400_000),
        } as never),
      ),
    ).toBe('ER_CHECK_CONSTRAINT_VIOLATED');
    await expect(ok.destroy()).rejects.toThrow(/never deleted/);
  });

  it('BR-18-20 lock and loaders are scoped by society', async () => {
    const hall = (await Amenity.findOne({ where: { societyId: w.sid, name: 'Clubhouse hall' } }))!;
    await amenityTx(async t => {
      const l = await lockAmenity(w.sid, hall.id, t);
      expect(l).toMatchObject({ id: hall.id, status: 'ACTIVE' });
      expect(await code(lockAmenity(other.sid, hall.id, t))).toBe(ERR.amenityNotFound);
      const occ = await occupancyOf(
        w.sid,
        hall.id,
        new Date('2026-11-01T00:00:00Z'),
        new Date('2026-12-31T00:00:00Z'),
        t,
      );
      expect(occ.map(o => o.status)).toEqual(['PENDING_APPROVAL']);
    });
    expect(await code(loadAmenity(other.sid, hall.id))).toBe(ERR.amenityNotFound);
    const { rules } = await loadAmenity(w.sid, hall.id);
    expect(rules.maxBookingsPerUnitPerMonth).toBe(2);
    const pending = (await Booking.findOne({
      where: { societyId: w.sid, amenityId: hall.id, status: 'PENDING_APPROVAL' },
    }))!;
    expect(
      await limitCounts(w.sid, hall.id, pending.unitId!, pending.localDate, new Date('2026-11-10T04:30:00Z')),
    ).toEqual({ week: 1, month: 1, active: 1 });
  });

  it('8.22 readers: upcoming, counts, gate today (no amounts, no token), link; other society sees nothing', async () => {
    const up = await bookings.upcomingForUnits(w.sid, [w.units[0]!.id], 20);
    expect(up.length).toBeGreaterThan(0);
    expect(up.every(b => b.unitId === w.units[0]!.id)).toBe(true);
    expect(up.map(b => b.startAt)).toEqual([...up.map(b => b.startAt)].sort());
    expect(await bookings.upcomingForUnits(other.sid, [w.units[0]!.id], 20)).toEqual([]);
    const counts = await bookings.countByStatus(w.sid, '2026-11-01', '2026-11-30');
    expect(counts.PENDING_APPROVAL).toBe(2);
    expect(counts.COMPLETED).toBe(2);
    expect(counts.WAITLISTED).toBe(0);
    const today = await bookings.todayForGate(w.sid);
    for (const g of today) {
      expect(Object.keys(g)).not.toContain('feePaise');
      expect(Object.keys(g)).not.toContain('checkInToken');
    }
    const any = (await Booking.findOne({ where: { societyId: w.sid, status: 'CONFIRMED' } }))!;
    expect((await bookings.getForLink(w.sid, any.id))?.amenityName).toBeTruthy();
    expect(await bookings.getForLink(other.sid, any.id)).toBeNull();
  });

  it('module 08 unit guard: a flat with active bookings cannot be archived', async () => {
    expect(await unitHasActiveBookings(w.sid, w.units[0]!.id)).toBe(ERR.unitHasActiveBookings);
    expect(await unitHasActiveBookings(other.sid, other.units[0]!.id)).toBeNull();
  });

  it('purge deletes the four tables of the society only', async () => {
    await seedAmenitiesFor(other.sid);
    const before = await acount('bookings', other.sid);
    const r = await purgeAmenities(w.sid);
    expect(r.deleted).toBeGreaterThan(10);
    for (const table of PURGE_TABLES) expect(await acount(table, w.sid)).toBe(0);
    expect(await acount('bookings', other.sid)).toBe(before);
    await sequelize.query('SELECT 1');
  });
});
