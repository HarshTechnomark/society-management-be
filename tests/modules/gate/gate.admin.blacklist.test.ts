import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditLog, BlacklistEntry, closeDb } from '../../../src/models';
import { events } from '../../helpers/auth';
import { idem } from '../../helpers/access';
import {
  ceid,
  gateClient,
  gateFile,
  gateHttp,
  gateWorld,
  resetGate,
  type GateWorld,
} from '../../helpers/gate';
import { gatePortCalls } from '../../../src/modules/gate/gate.ports';
import { gateTx } from '../../../src/modules/gate/gate.shared';
import { createWalkIn } from '../../../src/modules/gate/gate.visitors.core';
import { decryptCode, mobileHash, offlineHash } from '../../../src/modules/gate/gate.crypto';
import { addForStaff } from '../../../src/modules/gate/gate.blacklist.core';

/** Part 17.3 admin blacklist (8.11.5, BR-17-52; T17-06 through the gate core, T17-37). */
let w: GateWorld;
let http: Awaited<ReturnType<typeof gateHttp>>;

afterAll(closeDb);
beforeAll(async () => {
  await resetGate();
  w = await gateWorld('PREMIUM');
  http = await gateHttp(w);
}, 180_000);

const add = (body: Record<string, unknown>) =>
  http.admin('post', '/visitors/blacklist', body, { headers: idem() });

describe('blacklist CRUD', () => {
  it('validation, name-only BLOCK refused, create with hash only, duplicates, staff hook, realtime', async () => {
    expect((await add({ action: 'BLOCK', reason: 'Theft suspect' })).status).toBe(400);
    expect((await add({ personName: 'X', action: 'WATCH', reason: 'Theft suspect' })).status).toBe(400);
    expect((await add({ mobile: '5812345678', action: 'BLOCK', reason: 'Theft suspect' })).status).toBe(400);
    const nameOnly = await add({ personName: 'Ravi Kumar', action: 'BLOCK', reason: 'Theft suspect' });
    expect(nameOnly.status).toBe(422);
    expect(nameOnly.body.code).toBe('BLACKLIST_NAME_ONLY_BLOCK');
    const soon = await add({
      mobile: '9811111111',
      action: 'BLOCK',
      reason: 'Theft suspect',
      expiresAt: new Date(Date.parse('2026-11-01T06:00:00Z')).toISOString(),
    });
    expect(soon.status).toBe(422); // less than a day ahead

    events.length = 0;
    gatePortCalls.length = 0;
    const r = await add({
      personName: 'Ravi Kumar',
      mobile: '98111 11111'.replace(' ', ''),
      vehicleNumber: 'mh 12 ab 1234',
      action: 'BLOCK',
      reason: 'Stole a cycle in October',
      photoFileId: gateFile(w.sid, w.adminId, 'SECURITY_EVIDENCE'),
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      mobileLast4: '1111',
      mobileMasked: 'XXXXXX1111',
      vehicleNumber: 'MH12AB1234',
      status: 'ACTIVE',
      hasPhoto: true,
      version: 1,
    });
    const row = (await BlacklistEntry.findByPk(r.body.data.id))!;
    expect(row.mobileHash).toBe(mobileHash(w.sid, '9811111111'));
    // BR-27-48: an encrypted copy for the offline hash; never in the answer
    expect(decryptCode(row.mobileEnc!)).toBe('9811111111');
    expect(JSON.stringify(r.body)).not.toMatch(/mobileEnc|9811111111/);
    const audit = await AuditLog.findOne({
      where: { action: 'gate.blacklist_entry.created', entityId: String(row.id) },
    });
    expect(JSON.stringify(audit!.after)).toContain('1111');
    expect(JSON.stringify(audit!.after)).not.toContain(row.mobileHash!);
    expect(JSON.stringify(audit!.after)).not.toContain('9811111111');
    expect(JSON.stringify(audit!.after)).not.toContain(row.mobileEnc!);
    expect(gatePortCalls.find(c => c.fn === 'staff.onBlacklistChanged')?.input).toMatchObject({
      mobile: '9811111111',
      entryId: row.id,
      active: true,
    });
    expect(events.some(e => e.room === `society:${w.sid}:gate` && e.event === 'gate.blacklist.changed')).toBe(
      true,
    );

    const dupMobile = await add({ mobile: '9811111111', action: 'WATCH', reason: 'Another reason' });
    expect(dupMobile.status).toBe(409);
    expect(dupMobile.body.code).toBe('BLACKLIST_DUPLICATE');
    expect(
      (await add({ vehicleNumber: 'MH12AB1234', action: 'WATCH', reason: 'Another reason' })).body.code,
    ).toBe('BLACKLIST_DUPLICATE');

    // the gate core now blocks the mobile and counts the hit (T17-06)
    const blocked = await gateTx(t =>
      createWalkIn(
        w.guard,
        w.site,
        {
          clientEventId: ceid(),
          visitorType: 'GUEST',
          name: 'Ravi',
          mobile: '9811111111',
          unitIds: [w.a101],
          admitMode: 'REQUEST_APPROVAL',
          photoFileId: gateFile(w.sid, w.guardId),
        },
        t,
      ),
    ).catch((e: { code: string }) => e.code);
    expect(blocked).toBe('VISITOR_BLACKLISTED');

    const list = await http.admin('get', '/visitors/blacklist', undefined, { query: { q: '1111' } });
    expect(list.status).toBe(200);
    expect(list.body.data).toEqual([expect.objectContaining({ id: row.id, hitCount: 1 })]);
    expect(
      (await http.admin('get', '/visitors/blacklist', undefined, { query: { q: 'MH12' } })).body.data.length,
    ).toBe(1);
    expect((await http.accountant('get', '/visitors/blacklist')).status).toBe(403);
  });

  it('PATCH with version (T17-37), remove twice, expired entries give way to a new one', async () => {
    const r = await add({ personName: 'Watch Me', action: 'WATCH', reason: 'Loitering at night' });
    const id = r.body.data.id as number;
    const stale = await http.admin('patch', `/visitors/blacklist/${id}`, {
      reason: 'Changed reason',
      version: 7,
    });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('STALE_VERSION');
    const toBlock = await http.admin('patch', `/visitors/blacklist/${id}`, { action: 'BLOCK', version: 1 });
    expect(toBlock.body.code).toBe('BLACKLIST_NAME_ONLY_BLOCK');
    const p = await http.admin('patch', `/visitors/blacklist/${id}`, {
      reason: 'Loitering near the gate',
      expiresAt: '2026-12-31T00:00:00.000Z',
      version: 1,
    });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.data).toMatchObject({ version: 2, reason: 'Loitering near the gate' });
    const cleared = await http.admin('patch', `/visitors/blacklist/${id}`, { expiresAt: null, version: 2 });
    expect(cleared.body.data.expiresAt).toBeNull();
    const rm = await http.admin('post', `/visitors/blacklist/${id}/remove`, {
      reason: 'Resolved with police',
      version: 3,
    });
    expect(rm.body.data).toMatchObject({ status: 'REMOVED', removeReason: 'Resolved with police' });
    const rm2 = await http.admin('post', `/visitors/blacklist/${id}/remove`, {
      reason: 'Resolved with police',
      version: 4,
    });
    expect(rm2.body.code).toBe('INVALID_STATE');
    expect(
      (
        await http.admin('get', '/visitors/blacklist', undefined, { query: { status: 'REMOVED' } })
      ).body.data.map((x: { id: number }) => x.id),
    ).toContain(id);

    const exp = await add({
      mobile: '9822222222',
      action: 'BLOCK',
      reason: 'Temporary ban',
      expiresAt: '2026-11-03T00:00:00.000Z',
    });
    expect(exp.status).toBe(201);
    await BlacklistEntry.update(
      { expiresAt: new Date('2026-10-31T00:00:00Z') },
      { where: { id: exp.body.data.id } },
    );
    gatePortCalls.length = 0;
    const again = await add({ mobile: '9822222222', action: 'WATCH', reason: 'Watch after the ban' });
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    const retired = (await BlacklistEntry.findByPk(exp.body.data.id))!;
    expect(retired.status).toBe('REMOVED');
    expect(retired.mobileEnc).toBeNull(); // the encrypted copy goes with the entry
    expect((await BlacklistEntry.findByPk(again.body.data.id))!.mobileEnc).not.toBeNull();
    expect(
      gatePortCalls
        .filter(c => c.fn === 'staff.onBlacklistChanged')
        .map(c => (c.input as { active: boolean }).active),
    ).toEqual([false, true]);

    // isolation (T17-32)
    const other = await gateWorld('PREMIUM');
    const o = await gateHttp(other);
    expect(
      (
        await o.admin('patch', `/visitors/blacklist/${again.body.data.id}`, {
          reason: 'Hijack attempt',
          version: 1,
        })
      ).body.code,
    ).toBe('BLACKLIST_ENTRY_NOT_FOUND');
    expect(
      (
        await o.admin('post', `/visitors/blacklist/${again.body.data.id}/remove`, {
          reason: 'Hijack attempt',
          version: 1,
        })
      ).body.code,
    ).toBe('BLACKLIST_ENTRY_NOT_FOUND');
  });

  it('BR-27-48 bootstrap: every mobile entry has mobileHashOffline, also for a number that never visited; removed entries lose the copy', async () => {
    const block = await add({
      personName: 'Never Visited',
      mobile: '9833300099',
      action: 'BLOCK',
      reason: 'Fights at the gate',
    });
    const watch = await add({ mobile: '9833300088', action: 'WATCH', reason: 'Asks for money' });
    const vehicleOnly = await add({
      vehicleNumber: 'MH12ZZ0001',
      action: 'BLOCK',
      reason: 'Hit the barrier',
    });
    expect([block.status, watch.status, vehicleOnly.status]).toEqual([201, 201, 201]);
    const staff = await gateTx(t =>
      addForStaff(
        w.admin,
        { personType: 'STAFF', personId: 1, name: 'Old Cleaner', mobile: '9833300077', reason: 'Theft' },
        t,
      ),
    );
    const gate = await gateClient(w, w.guardId, 'GATE', { device: true });
    const b = await gate('get', '/gate/bootstrap');
    expect(b.status, JSON.stringify(b.body)).toBe(200);
    const d = b.body.data;
    const hashOf = (id: number) => d.blacklist.find((x: { id: number }) => x.id === id)?.mobileHashOffline;
    expect(hashOf(block.body.data.id)).toBe(offlineHash(d.offlineSalt, '9833300099'));
    expect(hashOf(watch.body.data.id)).toBe(offlineHash(d.offlineSalt, '9833300088'));
    expect(hashOf(staff.entryId)).toBe(offlineHash(d.offlineSalt, '9833300077'));
    expect(hashOf(vehicleOnly.body.data.id)).toBeNull();
    const raw = JSON.stringify(b.body);
    expect(raw).not.toMatch(/9833300099|9833300088|9833300077|mobileEnc/);

    const rm = await http.admin('post', `/visitors/blacklist/${block.body.data.id}/remove`, {
      reason: 'Apologised',
      version: 1,
    });
    expect(rm.status, JSON.stringify(rm.body)).toBe(200);
    expect((await BlacklistEntry.findByPk(block.body.data.id))!.mobileEnc).toBeNull();
  });
});
