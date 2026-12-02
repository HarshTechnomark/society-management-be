import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditLog, GuardShift, VisitorEntry, closeDb } from '../../../src/models';
import { now } from '../../../src/lib/clock';
import { as, idem, login, memberUser } from '../../helpers/access';
import { ceid, gateFile, gateHttp, gateWorld, resetGate, type GateWorld } from '../../helpers/gate';
import { gateTx } from '../../../src/modules/gate/gate.shared';
import { checkInEntry, createWalkIn, decideByResident } from '../../../src/modules/gate/gate.visitors.core';
import { receiveDelivery } from '../../../src/modules/gate/gate.deliveries.core';
import { raiseSos } from '../../../src/modules/gate/gate.sos.core';
import { sequelize } from '../../../src/models';
import type { WalkInResult } from '../../../src/modules/gate/gate.types';

/** Part 17.3 admin routes (8.11, 8.10 admin rows, 8.7.4 admin rows; T17-32, T17-34, T17-38, T17-39 CSV headers). One world for the file. */
let w: GateWorld;
let http: Awaited<ReturnType<typeof gateHttp>>;
let committee: ReturnType<typeof as>;

afterAll(closeDb);
beforeAll(async () => {
  await resetGate();
  w = await gateWorld('PREMIUM');
  http = await gateHttp(w);
  committee = as(await login(await memberUser(w.society, 'committee_member', { name: 'Cora Committee' })));
}, 180_000);

const walkIn = async (
  o: { name?: string; mobile?: string; type?: string; unitId?: number; purpose?: string } = {},
) =>
  (
    (await gateTx(t =>
      createWalkIn(
        w.guard,
        w.site,
        {
          clientEventId: ceid(),
          visitorType: (o.type ?? 'GUEST') as 'GUEST',
          name: o.name ?? 'Rahul Mehta',
          mobile: o.mobile ?? '9812345678',
          unitIds: [o.unitId ?? w.a101],
          admitMode: 'REQUEST_APPROVAL',
          photoFileId: gateFile(w.sid, w.guardId),
          purpose: o.purpose ?? 'Meeting',
        },
        t,
      ),
    )) as WalkInResult
  ).entries[0]!;
const inside = async (o: Parameters<typeof walkIn>[0] = {}) => {
  const e = await walkIn(o);
  const ctx = (o.unitId ?? w.a101) === w.a101 ? w.resident : { ...w.resident, unitIds: [o.unitId!] };
  await gateTx(t => decideByResident(ctx, e.id, { decision: 'APPROVE' }, t));
  await sequelize.transaction(t => checkInEntry(w.guard, w.site, e.id, {}, t));
  return e;
};

describe('visitor log, detail, export, exit (8.11.1 to 8.11.3)', () => {
  it('filters, search, masking per BR-17-59, detail timeline, photo link, admin exit', async () => {
    const a = await inside({ name: 'Asha Patil', mobile: '9812300001', purpose: 'Birthday' });
    const b = await walkIn({ name: 'Cab Driver', mobile: '9812300002', type: 'CAB' });
    const c = await inside({ name: 'Plumber Raju', mobile: '9812300003', type: 'SERVICE', unitId: w.a201 });

    const all = await http.admin('get', '/visitors/entries');
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    expect(all.body.pagination.total).toBe(3);
    const row = all.body.data.find((x: { id: number }) => x.id === a.id);
    expect(row).toMatchObject({
      status: 'INSIDE',
      approvedVia: 'Web push',
      entryGate: { id: w.gate1, name: 'Main Gate' },
    });
    // spec 11.1, BR-17-59: the list and detail are masked for everyone; the reveal route needs residents.contacts.view and is audited
    expect(JSON.stringify(all.body)).not.toContain('9812300001');
    expect(row.visitor.mobileMasked).toMatch(/^98XXXXX\d{3}$/);
    const shown = await http.admin('get', `/visitors/entries/${a.id}/mobile`);
    expect(shown.status, JSON.stringify(shown.body)).toBe(200);
    expect(shown.body.data).toEqual({ mobile: '9812300001' });
    const revealAudit = await AuditLog.findOne({
      where: { action: 'gate.visitor_entry.mobile_revealed', entityId: String(a.id) },
    });
    expect(revealAudit).not.toBeNull();
    expect(JSON.stringify(revealAudit!.after)).not.toContain('9812300001');
    expect((await committee('get', `/visitors/entries/${a.id}/mobile`)).body.code).toBe('PERMISSION_DENIED');
    const masked = await committee('get', '/visitors/entries');
    expect(masked.status).toBe(200);
    expect(JSON.stringify(masked.body)).not.toContain('9812300001');
    expect(masked.body.data[0].visitor.mobileMasked).toMatch(/^98XXXXX\d{3}$/);

    const q = async (query: Record<string, string>) =>
      (
        (await http.admin('get', '/visitors/entries', undefined, { query })).body.data as { id: number }[]
      ).map(x => x.id);
    expect(await q({ status: 'INSIDE' })).toEqual(expect.arrayContaining([a.id, c.id]));
    expect(await q({ status: 'INSIDE' })).not.toContain(b.id);
    expect(await q({ visitorType: 'CAB' })).toEqual([b.id]);
    expect(await q({ q: 'Asha' })).toEqual([a.id]);
    expect(await q({ q: '0003' })).toEqual([c.id]);
    expect(await q({ q: 'A-201' })).toEqual([c.id]);
    expect(await q({ q: 'Birth' })).toEqual([a.id]);
    expect(await q({ unitId: String(w.a201) })).toEqual([c.id]);
    expect(await q({ from: '2026-10-01', to: '2026-10-31' })).toEqual([]);
    const tooLong = await http.admin('get', '/visitors/entries', undefined, {
      query: { from: '2026-06-01', to: '2026-11-01' },
    });
    expect(tooLong.status).toBe(422);
    expect(tooLong.body.code).toBe('BUSINESS_RULE_FAILED');
    expect(
      (await http.admin('get', '/visitors/entries', undefined, { query: { sortBy: 'name' } })).status,
    ).toBe(400);

    const d = await http.admin('get', `/visitors/entries/${a.id}`);
    expect(d.status).toBe(200);
    expect(d.body.data.timeline.map((t: { label: string }) => t.label)).toEqual([
      'Entry recorded: Waiting for approval',
      'Decision recorded: Approved',
      'Checked in',
    ]);
    expect(d.body.data.timeline[1].byName).toBe('Riya Shah');
    expect((await http.admin('get', `/visitors/entries/${a.id}/photo-url`)).body.data.url).toBeTruthy();

    // admin exit: stale version, then exit, then INVALID_STATE (8.11.3)
    const ver = (await VisitorEntry.findByPk(a.id))!.version;
    expect(
      (await http.admin('post', `/visitors/entries/${a.id}/exit`, { reason: 'Left', version: ver + 5 })).body
        .code,
    ).toBe('STALE_VERSION');
    expect(
      (await committee('post', `/visitors/entries/${a.id}/exit`, { reason: 'Left', version: ver })).status,
    ).toBe(403);
    const ex = await http.admin('post', `/visitors/entries/${a.id}/exit`, {
      reason: 'Left by back gate',
      version: ver,
    });
    expect(ex.status, JSON.stringify(ex.body)).toBe(200);
    expect(ex.body.data.status).toBe('EXITED');
    expect((await VisitorEntry.findByPk(a.id))!.checkedOutBy).toBe(w.adminId);
    const ex2 = await http.admin('post', `/visitors/entries/${a.id}/exit`, {
      reason: 'Left by back gate',
      version: ver + 1,
    });
    expect(ex2.body.code).toBe('INVALID_STATE');
    expect(
      await AuditLog.findOne({ where: { action: 'gate.visitor_entry.exited', entityId: String(a.id) } }),
    ).toMatchObject({ reason: 'Left by back gate' });

    // permissions (T17-34)
    expect((await http.accountant('get', '/visitors/entries')).status).toBe(403);
  });

  it('CSV export: headers of 8.11.2, masked mobile without contacts, audit with the row count', async () => {
    const r = await http.admin('get', '/visitors/entries/export', undefined, {
      query: { visitorType: 'CAB' },
    });
    expect(r.status, r.text).toBe(200);
    expect(r.headers['content-type']).toContain('text/csv');
    const lines = r.text.trim().split('\r\n');
    expect(lines[0]).toBe('Name,Type,Purpose,Flat,Gate,In,Out,Approved via,Guests,Vehicle,Mobile');
    expect(lines[1]).toContain('Cab Driver,CAB');
    expect(lines[1]).toContain('9812300002');
    const audit = await AuditLog.findOne({
      where: { action: 'gate.visitor_entry.exported' },
      order: [['id', 'DESC']],
    });
    expect((audit!.after as { rows: number }).rows).toBe(1);
    expect((await committee('get', '/visitors/entries/export')).status).toBe(403);
  });
});

describe('passes and parcels (admin rows)', () => {
  it('admin pass for a flat and for the society; no code in admin responses; cancel', async () => {
    const start = new Date(now().getTime() + 3_600_000).toISOString();
    const until = new Date(now().getTime() + 4 * 3_600_000).toISOString();
    const base = {
      passType: 'ONE_TIME',
      visitorType: 'GUEST',
      visitorName: 'Event Guest',
      validFrom: start,
      validUntil: until,
    };
    expect((await http.admin('post', '/visitors/passes', base, { headers: idem() })).status).toBe(400); // unitId missing
    const flat = await http.admin(
      'post',
      '/visitors/passes',
      { ...base, unitId: w.a201, visitorMobile: '9812300077', sendToVisitor: false },
      { headers: idem() },
    );
    expect(flat.status, JSON.stringify(flat.body)).toBe(201);
    // admin pass responses are masked for every caller, even with residents.contacts.view (like the visitor log list)
    expect(flat.body.data.visitorMobile).toBeUndefined();
    expect(flat.body.data.visitorMobileMasked).toBe('98XXXXX077');
    expect(flat.body.data).not.toHaveProperty('code');
    expect(flat.body.data).not.toHaveProperty('qrToken');
    expect(flat.body.data).toMatchObject({ hostType: 'UNIT', unitLabel: 'A-201', status: 'ACTIVE' });
    const soc = await http.admin(
      'post',
      '/visitors/passes',
      { ...base, hostType: 'SOCIETY', guestCount: 50 },
      { headers: idem() },
    );
    expect(soc.status, JSON.stringify(soc.body)).toBe(201);
    expect(soc.body.data).toMatchObject({ hostType: 'SOCIETY', unitId: null, guestCount: 50 });

    const list = await http.admin('get', '/visitors/passes', undefined, { query: { hostType: 'SOCIETY' } });
    expect(list.body.data.map((p: { id: number }) => p.id)).toEqual([soc.body.data.id]);
    expect(JSON.stringify(list.body)).not.toMatch(/"code"|qrToken/);
    const flatList = await http.admin('get', '/visitors/passes', undefined, {
      query: { unitId: String(w.a201) },
    });
    const listed = flatList.body.data.find((p: { id: number }) => p.id === flat.body.data.id);
    expect(listed).toMatchObject({ visitorMobileMasked: '98XXXXX077' });
    expect(JSON.stringify(flatList.body)).not.toContain('9812300077');

    const c = await http.admin('post', `/visitors/passes/${flat.body.data.id}/cancel`, {
      version: 1,
      reason: 'Wrong flat',
    });
    expect(c.body.data.status).toBe('CANCELLED');
    expect(c.body.data.visitorMobile).toBeUndefined();
    expect(c.body.data.visitorMobileMasked).toBe('98XXXXX077');
    // the A-101 resident does not see A-201 passes
    expect((await http.res('get', `/me/visitor-passes/${flat.body.data.id}`)).body.code).toBe(
      'PASS_NOT_FOUND',
    );
  });

  it('parcel register and admin return with the version', async () => {
    const d = (await gateTx(t =>
      receiveDelivery(w.guard, w.site, { clientEventId: ceid(), unitId: w.a101, courierName: 'Flipkart' }, t),
    )) as { id: number };
    const list = await http.admin('get', '/visitors/deliveries', undefined, { query: { status: 'AT_GATE' } });
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    const row = list.body.data.find((x: { id: number }) => x.id === d.id);
    expect(row).toMatchObject({ courierName: 'Flipkart', ageHours: 0, unitLabel: 'A-101' });
    expect(row).not.toHaveProperty('collectCode');
    expect(
      (await http.admin('get', '/visitors/deliveries', undefined, { query: { courierName: 'flip' } })).body
        .data.length,
    ).toBe(1);
    const stale = await http.admin('post', `/visitors/deliveries/${d.id}/return`, {
      reason: 'Refused',
      version: 9,
    });
    expect(stale.body.code).toBe('STALE_VERSION');
    const ok = await http.admin('post', `/visitors/deliveries/${d.id}/return`, {
      reason: 'Refused by flat',
      version: row.version,
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data).toMatchObject({ status: 'RETURNED', returnReason: 'Refused by flat' });
    const again = await http.admin('post', `/visitors/deliveries/${d.id}/return`, {
      reason: 'Refused by flat',
      version: ok.body.data.version,
    });
    expect(again.body.code).toBe('INVALID_STATE');
  });
});

describe('summary (8.11.4)', () => {
  it('KPIs, guards on duty with a gate name, open SOS and latest inside', async () => {
    await GuardShift.create({
      societyId: w.sid,
      guardUserId: w.guardId,
      gateNodeId: w.gate1,
      plannedStart: null,
      plannedEnd: null,
      status: 'ON_DUTY',
      startedAt: now(),
      startDeviceId: w.device.id,
      sessionId: null,
      endedAt: null,
      endReason: null,
      handoverNote: null,
      handoverChecklist: null,
      handoverSnapshot: null,
      handoverToUserId: null,
      handoverAcknowledgedAt: null,
      handoverAcknowledgedBy: null,
      cancelReason: null,
      createdBy: null,
      updatedBy: null,
    });
    await gateTx(t =>
      raiseSos(
        w.resident,
        { via: 'RESIDENT_APP', site: { deviceId: null, gateNodeId: null } },
        { category: 'MEDICAL', unitId: w.a101 } as never,
        t,
      ),
    );
    const r = await http.admin('get', '/visitors/summary');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const s = r.body.data;
    expect(s.insideNow).toBe(await VisitorEntry.count({ where: { societyId: w.sid, status: 'INSIDE' } }));
    expect(s.entriesToday).toBe(await VisitorEntry.count({ where: { societyId: w.sid } }));
    expect(s.deliveriesToday).toBe(1); // no DELIVERY entries, one parcel received today
    expect(s.parcelsAtGate).toBe(0);
    expect(s.guardsOnDuty).toEqual([
      expect.objectContaining({
        userId: w.guardId,
        name: 'Pradeep Singh',
        gate: 'Main Gate',
        patrolPct: null,
      }),
    ]);
    expect(s.openSos).toEqual([
      expect.objectContaining({ category: 'MEDICAL', unitLabel: 'A-101', status: 'RAISED' }),
    ]);
    expect(s.latestInside[0]).toMatchObject({
      visitorName: expect.any(String),
      visitorType: expect.any(String),
    });
    expect(s.patrolCompliancePct).toBeNull();
    expect((await http.accountant('get', '/visitors/summary')).status).toBe(403);
  });
});

describe('tenant isolation (T17-32)', () => {
  it("another society's ids are 404 with the entity code", async () => {
    const e = await walkIn({ name: 'Iso Visitor', mobile: '9812300009' });
    const other = await gateWorld('PREMIUM');
    const o = await gateHttp(other);
    expect((await o.admin('get', `/visitors/entries/${e.id}`)).body.code).toBe('VISITOR_ENTRY_NOT_FOUND');
    expect((await o.admin('get', `/visitors/entries/${e.id}/photo-url`)).body.code).toBe(
      'VISITOR_ENTRY_NOT_FOUND',
    );
    expect(
      (await o.admin('post', `/visitors/entries/${e.id}/exit`, { reason: 'Left', version: 1 })).body.code,
    ).toBe('VISITOR_ENTRY_NOT_FOUND');
    expect((await o.admin('get', `/visitors/entries/${e.id}/mobile`)).body.code).toBe(
      'VISITOR_ENTRY_NOT_FOUND',
    );
    const pass = await http.admin(
      'post',
      '/visitors/passes',
      {
        passType: 'ONE_TIME',
        unitId: w.a101,
        visitorType: 'GUEST',
        visitorName: 'Iso Guest',
        validFrom: new Date(now().getTime() + 3_600_000).toISOString(),
        validUntil: new Date(now().getTime() + 7_200_000).toISOString(),
      },
      { headers: idem() },
    );
    expect(pass.status).toBe(201);
    expect(
      (await o.admin('post', `/visitors/passes/${pass.body.data.id}/cancel`, { version: 1 })).body.code,
    ).toBe('PASS_NOT_FOUND');
    const d = (await gateTx(t =>
      receiveDelivery(w.guard, w.site, { clientEventId: ceid(), unitId: w.a101, courierName: 'Amazon' }, t),
    )) as { id: number };
    expect(
      (await o.admin('post', `/visitors/deliveries/${d.id}/return`, { reason: 'Refused', version: 1 })).body
        .code,
    ).toBe('DELIVERY_NOT_FOUND');
    const bl = await http.admin(
      'post',
      '/visitors/blacklist',
      { personName: 'Iso Person', action: 'WATCH', reason: 'Seen loitering' },
      { headers: idem() },
    );
    expect(bl.status).toBe(201);
    expect(
      (await o.admin('patch', `/visitors/blacklist/${bl.body.data.id}`, { reason: 'Changed it', version: 1 }))
        .body.code,
    ).toBe('BLACKLIST_ENTRY_NOT_FOUND');
    expect(
      (
        await o.admin('post', `/visitors/blacklist/${bl.body.data.id}/remove`, {
          reason: 'Changed it',
          version: 1,
        })
      ).body.code,
    ).toBe('BLACKLIST_ENTRY_NOT_FOUND');
    // and the other society's lists do not show them
    expect((await o.admin('get', '/visitors/entries')).body.data).toEqual([]);
    expect((await o.admin('get', '/visitors/blacklist')).body.data).toEqual([]);
  });
});
