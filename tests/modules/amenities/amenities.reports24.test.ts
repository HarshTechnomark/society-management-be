import { beforeAll, describe, expect, it } from 'vitest';
import { BOOKING_STATUSES } from '../../../src/modules/amenities/amenities.constants';
import { bookings } from '../../../src/modules/amenities/amenities.public';
import { seedAmenitiesFor } from '../../../src/modules/amenities/amenities.seed';
import { amenityWorld, resetAmenities, type AmenityWorld } from '../../helpers/amenities';

/** Module 24 part 24.3 additive reader `bookings.countByStatusPerAmenity` (read-only; used by `ops.amenity_utilisation`). */

let w: AmenityWorld;
let other: AmenityWorld;
beforeAll(async () => {
  await resetAmenities();
  w = await amenityWorld('PREMIUM');
  other = await amenityWorld('STANDARD');
  await seedAmenitiesFor(w.sid);
  await seedAmenitiesFor(other.sid);
}, 180_000);

describe('bookings.countByStatusPerAmenity', () => {
  it('splits countByStatus per amenity (every status present) and adds up to it; other societies are not counted', async () => {
    const [per, all] = await Promise.all([
      bookings.countByStatusPerAmenity(w.sid, '2026-11-01', '2026-11-30'),
      bookings.countByStatus(w.sid, '2026-11-01', '2026-11-30'),
    ]);
    expect(Object.keys(per).length).toBeGreaterThan(0);
    for (const counts of Object.values(per))
      expect(Object.keys(counts).sort()).toEqual([...BOOKING_STATUSES].sort());
    for (const s of BOOKING_STATUSES)
      expect(
        Object.values(per).reduce((n, c) => n + c[s], 0),
        s,
      ).toBe(all[s]);
    const otherPer = await bookings.countByStatusPerAmenity(other.sid, '2026-11-01', '2026-11-30');
    for (const id of Object.keys(otherPer)) expect(per[Number(id)]).toBeUndefined();
    expect(await bookings.countByStatusPerAmenity(w.sid, '2020-01-01', '2020-01-31')).toEqual({});
  });
});
