import { Op, type Transaction } from 'sequelize';
import { UnitResident } from '../../models';
import type { Ctx } from '../../types/context';
import { lifecycle, vehiclesOwnedBy } from './parking.lifecycle';
import { societyIdOf, todayOf, unitHasParking } from './parking.shared';
import { unknownVehicle } from './parking.violations.service';

/**
 * Registrations other modules call back into (8.27, 9.4). The foundation registers them so the wiring is fixed. The unit guard and the module 09
 * hook are REAL; `onUnknownVehicle` belongs to part 19.3 (violations), which replaces the body and keeps the exported name.
 * Rules for the bodies: run inside the caller's transaction `t`; lock rows before changing them; be idempotent (re-check the state under the
 * lock); never notify or emit directly (`notifyAfterCommit`, `emitAfterCommit`).
 */

/** BR-19-62 module 08 unit guard (every plan): `UNIT_HAS_PARKING` or null. */
export const parkingUnitGuard = (
  societyId: number,
  unitId: number,
  t?: Transaction,
): Promise<string | null> => unitHasParking(societyId, unitId, t);

/**
 * BR-19-30 / module 09 BR-09-18 `parkingHooks.onUnitLinkEnded(ctx, unitId, residentId, t)`: when the resident has no link to the flat that
 * continues after today, the flat's registered vehicles owned by that resident become INACTIVE `RESIDENT_LEFT` and their stickers REVOKED (other
 * household cars unchanged, T19-29). Module 09 calls it inside its transaction after writing the link's `toDate`, so the links are read in `t`
 * (a link ending today counts as ended; a link with a later `toDate` or none keeps the vehicles and the nightly reconcile job handles it later).
 * Runs on every plan. Allotments belong to the flat, not the person (section 14), so nothing else changes.
 */
export async function onUnitLinkEnded(
  ctx: Ctx,
  unitId: number,
  residentId: number,
  t: Transaction,
): Promise<void> {
  const societyId = societyIdOf(ctx);
  const today = todayOf(ctx);
  const continuing = await UnitResident.count({
    where: { societyId, unitId, residentId, [Op.or]: [{ toDate: null }, { toDate: { [Op.gt]: today } }] },
    transaction: t,
  });
  if (continuing) return;
  for (const v of await vehiclesOwnedBy(societyId, unitId, residentId, t))
    await lifecycle.deactivateVehicle(ctx, v, 'RESIDENT_LEFT', t, { source: 'system' });
}

/**
 * Part 19.3, BR-19-51 `parkingHooks.onUnknownVehicle(ctx, { regNo, visitorEntryId, photoFileIds }, t)` from module 17: without
 * `parking.unknown_vehicle_alert` → `{ violationId: null }` and nothing else; with 1–5 photos a SYSTEM `UNREGISTERED_VEHICLE` violation
 * (BR-19-40 … 42); without photos only `parking.unknown_vehicle` to members with `parking.violations.edit`.
 */
export async function onUnknownVehicle(
  ctx: Ctx,
  input: { regNo: string; visitorEntryId: number | null; photoFileIds: number[] },
  t: Transaction,
): Promise<{ violationId: number | null }> {
  return unknownVehicle(ctx, input, t);
}
