import { Amenity, AmenityRule, Booking, Invoice, sequelize } from '../../src/models';
import { setNow } from '../../src/lib/clock';
import { invoices } from '../../src/modules/billing/billing.public';
import { SEED_AMENITIES } from '../../src/modules/amenities/amenities.seed';
import {
  assertConfig,
  validateAmenityConfig,
  validateRules,
} from '../../src/modules/amenities/amenities.rules';
import { settings } from '../../src/modules/society-setup/society-setup.public';
import type { AmenityConfig, RulesConfig } from '../../src/modules/amenities/amenities.types';
import type { Ctx } from '../../src/types/context';
import { systemCtx } from '../../src/types/context';
import { as, login } from './access';
import { amenityWorld, type AmenityWorld } from './amenities';

/**
 * Part 18.2 test helpers (booking lifecycle and money): amenities built from the 7.5 seed templates with overrides, signed-in clients of the
 * world's users (the logins `amenityWorld` already made are cached), IST clock moves, and a module 12 stand-in that pays invoices.
 */
export type SeedKey = 'hall' | 'gym' | 'pool' | 'court' | 'guest' | 'terrace';

export async function addAmenity(
  w: AmenityWorld,
  key: SeedKey,
  o: {
    name?: string;
    config?: Partial<AmenityConfig>;
    rules?: Partial<RulesConfig>;
    status?: 'ACTIVE' | 'INACTIVE';
  } = {},
): Promise<Amenity> {
  const s = SEED_AMENITIES.find(x => x.key === key)!;
  const config = { ...s.config, ...(o.config ?? {}) };
  const rules = { ...s.rules, ...(o.rules ?? {}) };
  assertConfig(validateAmenityConfig(config));
  assertConfig(validateRules(rules, config));
  return sequelize.transaction(async t => {
    const a = await Amenity.create(
      {
        societyId: w.sid,
        name: o.name ?? `${s.name} ${Math.floor(Math.random() * 1e6)}`,
        amenityType: s.amenityType,
        description: s.description,
        locationNodeId: w.clubhouseNodeId,
        coverPhotoFileId: null,
        ...config,
        status: o.status ?? 'ACTIVE',
        inactiveReason: o.status === 'INACTIVE' ? 'Closed for repairs' : null,
        sortOrder: 10,
        createdBy: null,
        updatedBy: null,
      } as never,
      { transaction: t },
    );
    await AmenityRule.create(
      { societyId: w.sid, amenityId: a.id, ...rules, createdBy: null, updatedBy: null } as never,
      {
        transaction: t,
      },
    );
    return a;
  });
}

type M = 'get' | 'post' | 'patch' | 'put' | 'delete';
export type Client = (
  m: M,
  path: string,
  body?: unknown,
  o?: Record<string, unknown>,
) => Promise<{ status: number; body: any }>;

/** The chairman (admin app) of the world. */
export const adminClient = async (w: AmenityWorld): Promise<Client> =>
  as(await login({ id: w.adminId } as never)) as Client;
/** Owner `i` (resident app, society selected). */
export const ownerClient = async (w: AmenityWorld, i: number): Promise<Client> =>
  as(
    await login({ id: w.owners[i]!.userId } as never, { app: 'RESIDENT', societyId: w.sid }),
    'RESIDENT',
  ) as Client;
export const tenantClient = async (w: AmenityWorld): Promise<Client> =>
  as(
    await login({ id: w.tenantA102.userId } as never, { app: 'RESIDENT', societyId: w.sid }),
    'RESIDENT',
  ) as Client;

/** Clock at a society-local (IST) wall time, e.g. `ist('2026-11-13', '11:00')`. */
export const ist = (date: string, hm: string): void => setNow(`${date}T${hm}:00+05:30`);

/** Module 12 stand-in: pays an invoice in full (module 11 `applyAllocation`, as a capture would). */
export async function payInvoice(societyId: number, invoiceId: number): Promise<void> {
  const inv = (await Invoice.findByPk(invoiceId))!;
  const out = Number(inv.outstandingPaise);
  if (out <= 0) return;
  await sequelize.transaction(t =>
    invoices.applyAllocation(
      {
        ...systemCtx('t'),
        society: { id: societyId, name: '', status: 'ACTIVE', timezone: 'Asia/Kolkata', planKey: '' },
      },
      invoiceId,
      out,
      t,
    ),
  );
}

export async function setAmenitySetting(societyId: number, key: string, value: unknown): Promise<void> {
  const ctx = {
    ...systemCtx('t'),
    society: { id: societyId, name: '', status: 'ACTIVE', timezone: 'Asia/Kolkata', planKey: '' },
  };
  await sequelize.transaction(t => settings.set(ctx, societyId, key, value as never, t));
}

export const bookingRow = (id: number) => Booking.findByPk(id).then(b => b!);

/** A world for 18.2 with the hall (no approval unless asked) and the court. */
export async function bookingWorld(
  plan: 'STARTER' | 'STANDARD' | 'PREMIUM' = 'PREMIUM',
): Promise<AmenityWorld> {
  return amenityWorld(plan);
}
export type { AmenityWorld, Ctx };
