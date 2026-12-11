import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, ResidentPreference, closeDb } from '../../../src/models';
import { setSources } from '../../../src/modules/resident/resident.sources';
import { call } from '../../helpers/auth';
import { residentSociety } from '../../helpers/residents';
import { featureOff } from '../../helpers/society-setup';
import { residentWorld, resetResident, setSocietyStatus, type World } from '../../helpers/resident';

afterAll(closeDb);
let w: World;
beforeEach(async () => {
  await resetResident();
  w = await residentWorld();
});

describe('GET /me/units and PUT /me/active-unit (8.5, 8.6)', () => {
  it('T25-25 multi-flat owner: both flats with dues and pending visitors; family member sees no money', async () => {
    setSources({ waitingCounts: async () => new Map([[w.a102.id, 2]]) });
    const r = await w.owner.c('get', '/me/units');
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual({
      defaultUnitId: w.a101.id,
      units: [
        {
          unitId: w.a101.id,
          label: 'A-101',
          buildingName: 'Tower A',
          relation: 'OWNER',
          isDefault: true,
          outstandingPaise: 0,
          overduePaise: 0,
          pendingVisitors: 0,
        },
        {
          unitId: w.a102.id,
          label: 'A-102',
          buildingName: 'Tower A',
          relation: 'OWNER',
          isDefault: false,
          outstandingPaise: 0,
          overduePaise: 0,
          pendingVisitors: 2,
        },
      ],
    });
    const fam = await w.family.c('get', '/me/units');
    expect(fam.body.data.units).toEqual([
      {
        unitId: w.a101.id,
        label: 'A-101',
        buildingName: 'Tower A',
        relation: 'FAMILY',
        isDefault: true,
        outstandingPaise: null,
        overduePaise: null,
        pendingVisitors: 0,
      },
    ]);
    expect((await call('get', '/me/units', undefined, { app: 'RESIDENT' })).status).toBe(401);
  });

  it('PUT /me/active-unit stores the default (no audit, BR-25-33); 404 for a flat of another society or not held; 400 bad body', async () => {
    const r = await w.owner.c('put', '/me/active-unit', { unitId: w.a102.id });
    expect([r.status, r.body.data]).toEqual([200, { defaultUnitId: w.a102.id }]);
    const p = await ResidentPreference.findOne({ where: { userId: w.owner.user.id } });
    expect(p!.defaultUnitBySociety).toEqual({ [String(w.sid)]: w.a102.id });
    expect(await AuditLog.count({ where: { action: 'resident.preferences.updated' } })).toBe(0);
    expect((await w.owner.c('get', '/me/units')).body.data.defaultUnitId).toBe(w.a102.id);
    const other = await residentSociety({ flats: 1, name: 'Green Park CHS' });
    for (const unitId of [other.unit(1).id, w.a103.id]) {
      const bad = await w.owner.c('put', '/me/active-unit', { unitId });
      expect([bad.status, bad.body.code]).toEqual([404, 'UNIT_NOT_FOUND']);
    }
    for (const body of [{}, { unitId: 'x' }, { unitId: w.a101.id, extra: 1 }]) {
      const bad = await w.owner.c('put', '/me/active-unit', body);
      expect([bad.status, bad.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    }
  });

  it('T25-26 PUT /me/active-unit works while the society is SUSPENDED (allow-list); 423 when CLOSED', async () => {
    await setSocietyStatus(w.sid, 'SUSPENDED');
    expect((await w.owner.c('put', '/me/active-unit', { unitId: w.a102.id })).status).toBe(200);
    expect((await w.owner.c('get', '/me/units')).status).toBe(200);
    await setSocietyStatus(w.sid, 'CLOSED');
    const r = await w.owner.c('put', '/me/active-unit', { unitId: w.a101.id });
    expect([r.status, r.body.code]).toEqual([423, 'SOCIETY_CLOSED']);
  });
});

const INVOICES = (unitId: number) => async () =>
  ({
    items: [
      { id: 71, unitId, invoiceNo: 'INV/2026-27/000071', periodLabel: 'Oct 2026', status: 'OVERDUE' },
      { id: 72, unitId, invoiceNo: 'INV/2026-27/000072', periodLabel: 'Nov 2026', status: 'ISSUED' },
    ],
  }) as never;

describe('GET /me/search (8.7)', () => {
  it('T25-28 "lift" finds the caller’s ticket and a building issue, never another flat’s private ticket', async () => {
    setSources({
      myTickets: async () =>
        ({
          items: [
            {
              id: 1,
              ticketNo: 'T-1',
              title: 'Lift light broken',
              status: 'OPEN',
              kind: 'UNIT',
              unit: { id: w.a101.id },
            },
            {
              id: 2,
              ticketNo: 'T-2',
              title: 'Lift 2 stopped',
              status: 'IN_PROGRESS',
              kind: 'BUILDING',
              unit: null,
            },
            {
              id: 3,
              ticketNo: 'T-3',
              title: 'Lift noise',
              status: 'OPEN',
              kind: 'UNIT',
              unit: { id: w.a102.id },
            },
            {
              id: 4,
              ticketNo: 'T-4',
              title: 'Tap leak',
              status: 'OPEN',
              kind: 'UNIT',
              unit: { id: w.a101.id },
            },
          ],
        }) as never,
    });
    const r = await w.owner.c('get', '/me/search?q=lift&types=TICKET');
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual({
      q: 'lift',
      results: [
        { type: 'TICKET', id: 1, title: 'Lift light broken', subtitle: 'Open', deepLink: '/help/tickets/1' },
        {
          type: 'TICKET',
          id: 2,
          title: 'Lift 2 stopped',
          subtitle: 'In progress',
          deepLink: '/help/issues/2',
        },
      ],
      skipped: [],
    });
  });

  it('T25-29 a family member without dues permission gets no INVOICE results (type skipped); the owner does', async () => {
    setSources({ invoices: INVOICES(w.a101.id) });
    const own = await w.owner.c('get', '/me/search?q=oct&types=INVOICE');
    expect(own.body.data.results).toEqual([
      {
        type: 'INVOICE',
        id: 71,
        title: 'INV/2026-27/000071 · Oct 2026',
        subtitle: 'Overdue',
        deepLink: '/pay/invoices/71',
      },
    ]);
    const fam = await w.family.c('get', '/me/search?q=oct&types=INVOICE');
    expect(fam.body.data).toEqual({ q: 'oct', results: [], skipped: ['INVOICE'] });
  });

  it('T25-30 q of one letter, 61 letters or control characters: 400; bad types / limit: 400', async () => {
    for (const q of [
      '?q=a',
      `?q=${'a'.repeat(61)}`,
      '?q=ab%00cd',
      '?q=lift&types=BOGUS',
      '?q=lift&limit=11',
      '?q=lift&limit=0',
      '?',
      '?q=lift&x=1',
    ]) {
      const r = await w.owner.c('get', `/me/search${q}`);
      expect([r.status, r.body.code], q).toEqual([400, 'VALIDATION_FAILED']);
    }
  });

  it('T25-31 the 31st search in a minute: 429 RATE_LIMITED', async () => {
    setSources({
      invoices: INVOICES(w.a101.id),
      notices: async () => ({ items: [], pagination: { total: 0 } }) as never,
      myTickets: async () => ({ items: [] }) as never,
      documents: async () => ({ data: [] }) as never,
      amenities: async () => ({ items: [] }) as never,
    });
    for (let i = 0; i < 30; i++) expect((await w.owner.c('get', '/me/search?q=nov')).status).toBe(200);
    const r = await w.owner.c('get', '/me/search?q=nov');
    expect([r.status, r.body.code]).toEqual([429, 'RATE_LIMITED']);
    // per user: the tenant is not limited
    expect((await w.tenant.c('get', '/me/search?q=nov')).status).toBe(200);
  });

  it('an owner type that fails or is not in the plan is skipped; the others still answer; limit per type', async () => {
    setSources({
      invoices: INVOICES(w.a101.id),
      documents: () => Promise.reject(new Error('down')),
      amenities: async () =>
        ({ items: [{ id: 5, name: 'Clubhouse 2026', amenityType: 'CLUBHOUSE' }] }) as never,
    });
    const r = await w.owner.c('get', '/me/search?q=2026&limit=1&types=INVOICE,DOCUMENT,AMENITY');
    expect(r.body.data.results).toEqual([
      {
        type: 'INVOICE',
        id: 71,
        title: 'INV/2026-27/000071 · Oct 2026',
        subtitle: 'Overdue',
        deepLink: '/pay/invoices/71',
      },
      {
        type: 'AMENITY',
        id: 5,
        title: 'Clubhouse 2026',
        subtitle: 'Clubhouse',
        deepLink: '/community/amenities/5',
      },
    ]);
    expect(r.body.data.skipped).toEqual(['DOCUMENT']);
    await featureOff(w.sid, 'amenities.amenity_catalogue');
    const off = await w.owner.c('get', '/me/search?q=2026&types=AMENITY');
    expect(off.body.data).toEqual({ q: '2026', results: [], skipped: ['AMENITY'] });
  });

  it('unitId of a flat not held: 404 UNIT_NOT_FOUND; CLOSED society: 423', async () => {
    const r = await w.owner.c('get', `/me/search?q=lift&unitId=${w.a103.id}`);
    expect([r.status, r.body.code]).toEqual([404, 'UNIT_NOT_FOUND']);
    await setSocietyStatus(w.sid, 'CLOSED');
    const c = await w.owner.c('get', '/me/search?q=lift');
    expect([c.status, c.body.code]).toEqual([423, 'SOCIETY_CLOSED']);
  });
});
