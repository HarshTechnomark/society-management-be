import type { Transaction } from 'sequelize';
import type { Ctx } from '../../types/context';
import { chargeHeads, invoices } from '../billing/billing.public';
import { payments } from '../payments/payments.public';
import { bookings } from '../amenities/amenities.public';
import { locations } from '../society-setup/society-setup.public';

/**
 * PART B seam (README 7): what events need from other modules. Modules 08, 11, 12 and 18 are BUILT, so the defaults are the REAL public
 * APIs; tests replace one function with `setEventPorts({ money: { cancelBySource } })` and restore with `setEventPorts()`.
 *
 * - `money` (module 11): `createAdHoc` (BR-26-35, refType `event_rsvp`), `cancelBySource` / `creditBySource` (BR-26-36), `headUsable`
 *   (BR-26-34 `community.eventChargeHeadKey` names an ACTIVE, non-system head; seeds the society's heads on first use).
 * - `collections` (module 12): `get` (BR-26-34 COLLECTION mode, the event page shows `{ id, title, targetPaise, collectedPaise, status }`).
 * - `bookings` (module 18): `getForLink` (BR-26-30; additive module 18 reader, already present).
 * - `locations` (module 08): `get` (BR-26-30 LOCATION venue: an ACTIVE node of the society).
 */
export interface EventMoneyPort {
  createAdHoc: typeof invoices.createAdHoc;
  cancelBySource: typeof invoices.cancelBySource;
  creditBySource: typeof invoices.creditBySource;
  headUsable(societyId: number, key: string): Promise<boolean>;
}
export interface EventCollection {
  id: number;
  title: string;
  targetPaise: number;
  collectedPaise: number;
  status: string;
}
export interface EventBooking {
  id: number;
  amenityName: string;
  unitId: number;
  startAt: string;
  endAt: string;
  status: string;
}
export interface EventPorts {
  money: EventMoneyPort;
  collections: { get(societyId: number, id: number): Promise<EventCollection | null> };
  bookings: { getForLink(societyId: number, bookingId: number): Promise<EventBooking | null> };
  locations: {
    get(societyId: number, nodeId: number): Promise<{ id: number; name: string; status: string } | null>;
  };
}

export const defaultEventPorts: EventPorts = {
  money: {
    createAdHoc: (ctx: Ctx, input, t: Transaction) => invoices.createAdHoc(ctx, input, t),
    cancelBySource: (ctx, invoiceId, input, t) => invoices.cancelBySource(ctx, invoiceId, input, t),
    creditBySource: (ctx, invoiceId, input, t) => invoices.creditBySource(ctx, invoiceId, input, t),
    async headUsable(societyId, key) {
      let head = await chargeHeads.findByKey(societyId, key);
      if (!head) {
        await chargeHeads.ensureSeeded(societyId);
        head = await chargeHeads.findByKey(societyId, key);
      }
      return !!head && head.status === 'ACTIVE' && !head.isSystem;
    },
  },
  collections: {
    async get(societyId, id) {
      const c = await payments.collections.get(societyId, id);
      return c
        ? {
            id: c.id,
            title: c.title,
            targetPaise: c.targetPaise,
            collectedPaise: c.collectedPaise,
            status: c.status,
          }
        : null;
    },
  },
  bookings: {
    async getForLink(societyId, bookingId) {
      const b = await bookings.getForLink(societyId, bookingId);
      return b
        ? {
            id: Number(b.id),
            amenityName: b.amenityName,
            unitId: Number(b.unitId),
            startAt: b.startAt,
            endAt: b.endAt,
            status: b.status,
          }
        : null;
    },
  },
  locations: {
    async get(societyId, nodeId) {
      const n = await locations.get(societyId, nodeId);
      return n ? { id: n.id, name: n.name, status: n.status } : null;
    },
  },
};

let current: EventPorts = defaultEventPorts;
export const eventPorts = (): EventPorts => current;
/** Replace some functions (tests). Pass nothing to restore the real modules. */
export function setEventPorts(p?: { [K in keyof EventPorts]?: Partial<EventPorts[K]> }): void {
  if (!p) {
    current = defaultEventPorts;
    return;
  }
  const next = { ...current } as EventPorts;
  for (const k of Object.keys(p) as (keyof EventPorts)[])
    (next as unknown as Record<string, unknown>)[k] = { ...current[k], ...p[k] };
  current = next;
}
