import { createHash, randomUUID } from 'node:crypto';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuditLog, Notification, ParkingWaitlist } from '../../../src/models';
import { setNow } from '../../../src/lib/clock';
import { parkingPortCalls, setParkingPorts } from '../../../src/modules/parking/parking.ports';
import { runLottery } from '../../../src/modules/parking/parking.rules';
import { runWaitlistOffers } from '../../../src/modules/parking/parking.waitlist.jobs';
import { placeholderFiles } from '../../../src/modules/societies/societies.ports';
import { idem } from '../../helpers/access';
import { parkingWorld, resetParking, type ParkingWorld } from '../../helpers/parking';
import { makeBuilding, makeUnit, memberOf, setupSociety } from '../../helpers/society-setup';
import { holderAllotment, slot, vehicle } from './parking.waitlist.fixtures';
import { now } from '../../../src/lib/clock';

/** Part 19.4 lottery draws (8.17; BR-19-56 … 58): T19-24 route half, T19-25, T19-26, T19-35 seed text, T19-31 draw keys. */
let w: ParkingWorld;
let secretary: Awaited<ReturnType<typeof memberOf>>;
let flats: { id: number; label: string }[];
let otherC: ParkingWorld['c'];
const BASE = '2026-11-16T04:30:00Z';
const SEED = 'Sensex close 14-Nov-2026 77,412.35';

beforeAll(async () => {
  await resetParking();
  w = await parkingWorld('PREMIUM');
  const c = await makeBuilding(w.c, { code: 'C' });
  flats = [...w.units, await makeUnit(w.c, c.id, '0704', 7), await makeUnit(w.c, c.id, '0301', 3)].map(u => ({
    id: u.id,
    label: u.label,
  }));
  secretary = await memberOf(w.society, 'secretary');
  otherC = (await setupSociety({ plan: 'PREMIUM', name: 'Foreign CHS' })).c;
}, 240_000);
afterEach(() => {
  vi.restoreAllMocks();
  setNow(BASE);
});

const admin = (m: 'get' | 'post', path: string, body?: unknown, headers = idem()) =>
  w.c(m, path, body, m === 'post' ? { headers } : {});
const sec = (m: 'get' | 'post', path: string, body?: unknown) =>
  secretary.c(m, path, body, m === 'post' ? { headers: idem() } : {});
const owner = (i: number) => (m: 'get' | 'post', path: string, body?: unknown) =>
  w.owners[i]!.c(m, path, body, m === 'post' ? { headers: idem() } : {});
const codeOf = (r: { status: number; body: { code?: string } }) => [r.status, r.body.code];
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
const entry = (id: number) => ParkingWaitlist.findByPk(id).then(e => e!);

let ids: number[] = [];
let slots: { id: number; slotCode: string }[] = [];
let draw: {
  drawRef: string;
  drawKey: string;
  entries: { entryId: number; rank: number; slotCode: string | null; drawHash: string }[];
};

describe('BR-19-56 / 57 run (T19-24 route half, T19-35)', () => {
  it('rejects bad input, then draws deterministically and stores the result file', async () => {
    // five flats: three without a slot (NO_SLOT), two already holding one (ADDITIONAL)
    for (const f of flats) await vehicle(w.sid, f.id);
    const held = [await slot(w.sid, 'H-001'), await slot(w.sid, 'H-002')];
    await holderAllotment(w.sid, held[0]!.id, flats[0]!.id);
    await holderAllotment(w.sid, held[1]!.id, flats[3]!.id);
    slots = [await slot(w.sid, 'B2-010'), await slot(w.sid, 'B2-011'), await slot(w.sid, 'B2-012')];
    const guest = await slot(w.sid, 'G-09', { slotUsage: 'GUEST' });
    const two = await slot(w.sid, 'S-90', { vehicleClass: 'TWO_WHEELER' });
    const run = (body: Record<string, unknown>, headers = idem()) =>
      admin('post', '/parking/waitlist/draws', body, headers);

    const none = await run({ vehicleClass: 'FOUR_WHEELER', slotIds: [slots[0]!.id], seedText: SEED });
    expect(codeOf(none)).toEqual([422, 'DRAW_NO_ENTRIES']);
    ids = [];
    for (const f of flats)
      ids.push(
        (await admin('post', '/parking/waitlist', { unitId: f.id, vehicleClass: 'FOUR_WHEELER' })).body.data
          .id,
      );
    const groups = await ParkingWaitlist.findAll({ where: { id: ids } });
    expect(groups.filter(g => g.priorityGroup === 'ADDITIONAL')).toHaveLength(2);

    expect(
      codeOf(await run({ vehicleClass: 'FOUR_WHEELER', slotIds: [slots[0]!.id], seedText: 'Sensex7' })),
    ).toEqual([400, 'VALIDATION_FAILED']); // T19-35: 7 characters
    expect(
      codeOf(
        await run({ vehicleClass: 'FOUR_WHEELER', slotIds: [slots[0]!.id, slots[0]!.id], seedText: SEED }),
      ),
    ).toEqual([400, 'VALIDATION_FAILED']);
    expect(codeOf(await run({ vehicleClass: 'FOUR_WHEELER', slotIds: [], seedText: SEED }))).toEqual([
      400,
      'VALIDATION_FAILED',
    ]);
    const bad = await run({
      vehicleClass: 'FOUR_WHEELER',
      slotIds: [slots[0]!.id, guest.id, two.id, held[0]!.id, 999999],
      seedText: SEED,
    });
    expect(codeOf(bad)).toEqual([422, 'DRAW_SLOTS_INVALID']);
    expect(bad.body.errors.map((e: { slotId: number; message: string }) => [e.slotId, e.message])).toEqual([
      [guest.id, 'SLOT_NOT_ALLOTTABLE'],
      [two.id, 'SLOT_CLASS_MISMATCH'],
      [held[0]!.id, 'SLOT_ALREADY_ALLOTTED'],
      [999999, 'SLOT_NOT_FOUND'],
    ]);
    expect(await ParkingWaitlist.count({ where: { societyId: w.sid, drawStatus: 'PENDING' } })).toBe(0);

    const key = idem();
    const body = { vehicleClass: 'FOUR_WHEELER', slotIds: slots.map(s => s.id), seedText: SEED };
    const r = await run(body, key);
    expect(r.status).toBe(201);
    draw = r.body.data;
    expect(draw.drawRef).toMatch(/^PLO\/\d{4}-\d{2}\/\d{6}$/);
    expect(draw.drawKey).toBe(draw.drawRef.replace(/\//g, '-'));
    const expected = runLottery(
      SEED,
      groups.map(g => ({ entryId: g.id, priorityGroup: g.priorityGroup })),
      slots.map(s => s.id),
    );
    expect(r.body.data).toMatchObject({
      algorithm: 'LOTTERY_V1',
      seedText: SEED,
      snapshotHash: sha(JSON.stringify([...ids].sort((a, b) => a - b))),
      drawStatus: 'PENDING',
      drawnBy: { id: w.adminId },
    });
    const code = new Map(slots.map(s => [s.id, s.slotCode]));
    expect(r.body.data.entries).toEqual(
      expected.entries.map(e => ({
        entryId: e.entryId,
        unitLabel: flats.find(f => f.id === groups.find(g => g.id === e.entryId)!.unitId)!.label,
        priorityGroup: e.priorityGroup,
        drawHash: sha(`${SEED}:${e.entryId}`),
        rank: e.rank,
        slotCode: e.slotId ? code.get(e.slotId) : null,
      })),
    );
    // NO_SLOT entries take ranks 1…3
    expect(
      r.body.data.entries.slice(0, 3).every((e: { priorityGroup: string }) => e.priorityGroup === 'NO_SLOT'),
    ).toBe(true);
    // the same key replays the same draw; the same inputs while it is pending are refused
    const replay = await run(body, key);
    expect([replay.status, replay.body.data.drawRef]).toEqual([201, draw.drawRef]);
    expect(codeOf(await run(body))).toEqual([409, 'DRAW_PENDING_CONFIRMATION']);

    // result file: PARKING_RECORD JSON with masked labels, id on every row
    const store = parkingPortCalls.filter(c => c.fn === 'files.storeSystemFile');
    expect(store).toHaveLength(1);
    const fileId = (store[0]!.input as { fileId: number }).fileId;
    expect(r.body.data.resultFileId).toBe(fileId);
    const json = JSON.parse(placeholderFiles.get(fileId)!.content!.toString('utf8'));
    expect(json).toMatchObject({ drawRef: draw.drawRef, seedText: SEED, algorithm: 'LOTTERY_V1' });
    expect(json.entries.every((e: { unitLabel: string }) => e.unitLabel === 'X-XXXX')).toBe(true);
    expect(await ParkingWaitlist.count({ where: { drawRef: draw.drawRef, drawResultFileId: fileId } })).toBe(
      5,
    );
    expect(
      await AuditLog.count({
        where: { entityType: 'parking_draw', entityId: draw.drawRef, action: 'parking.waitlist.drawn' },
      }),
    ).toBe(1);
    expect(
      await Notification.count({ where: { societyId: w.sid, templateKey: 'parking.lottery_pending' } }),
    ).toBeGreaterThan(0);
  });

  it('8.17 read: admin view, masked /me view for participants, 404 and 400 keys', async () => {
    const got = await admin('get', `/parking/waitlist/draws/${draw.drawKey}`);
    expect(got.status).toBe(200);
    expect(got.body.data.entries).toEqual(draw.entries);
    const me = await owner(1)('get', `/me/parking/draws/${draw.drawKey}`);
    expect(me.status).toBe(200);
    const labels = me.body.data.entries.map((e: { unitLabel: string }) => e.unitLabel);
    expect(labels.filter((l: string) => l === flats[1]!.label)).toHaveLength(1);
    expect(labels.filter((l: string) => l === 'X-XXXX')).toHaveLength(4);
    expect(me.body.data.entries.map((e: { drawHash: string }) => e.drawHash)).toEqual(
      draw.entries.map(e => e.drawHash),
    );
    expect(codeOf(await admin('get', '/parking/waitlist/draws/PLO-2026-27-999999'))).toEqual([
      404,
      'DRAW_NOT_FOUND',
    ]);
    expect(codeOf(await admin('get', '/parking/waitlist/draws/PLO-26-27-1'))).toEqual([
      400,
      'VALIDATION_FAILED',
    ]);
    // T19-31: another society
    for (const [m, p, b] of [
      ['get', '', undefined],
      ['post', '/confirm', { confirm: true }],
      ['post', '/reject', { reason: 'Not ours' }],
    ] as const)
      expect(
        codeOf(
          await otherC(
            m,
            `/parking/waitlist/draws/${draw.drawKey}${p}`,
            b,
            m === 'post' ? { headers: idem() } : {},
          ),
        ),
        p,
      ).toEqual([404, 'DRAW_NOT_FOUND']);
  });
});

describe('BR-19-58 confirm (T19-25) and next-rank offers (T19-26)', () => {
  it('maker-checker, step-up, then ranks 1…3 OFFERED with a 7-day deadline', async () => {
    const own = await admin('post', `/parking/waitlist/draws/${draw.drawKey}/confirm`, { confirm: true });
    expect(codeOf(own)).toEqual([409, 'MAKER_CHECKER_VIOLATION']);
    setNow('2026-11-16T04:36:00Z'); // the secretary signed in more than 5 minutes ago
    expect(
      codeOf(await sec('post', `/parking/waitlist/draws/${draw.drawKey}/confirm`, { confirm: true })),
    ).toEqual([401, 'REAUTH_REQUIRED']);
    setNow(BASE);
    expect(
      codeOf(await sec('post', `/parking/waitlist/draws/${draw.drawKey}/confirm`, { confirm: 1 })),
    ).toEqual([400, 'VALIDATION_FAILED']);
    const ok = await sec('post', `/parking/waitlist/draws/${draw.drawKey}/confirm`, { confirm: true });
    expect(ok.status).toBe(200);
    expect(ok.body.data.drawStatus).toBe('CONFIRMED');
    const rows = await ParkingWaitlist.findAll({
      where: { drawRef: draw.drawRef },
      order: [['drawRank', 'ASC']],
    });
    expect(rows.map(r => r.status)).toEqual(['OFFERED', 'OFFERED', 'OFFERED', 'WAITING', 'WAITING']);
    expect(rows.slice(0, 3).map(r => r.offeredSlotId)).toEqual(slots.map(s => s.id));
    for (const r of rows.slice(0, 3)) {
      expect(r.offerSource).toBe('DRAW');
      expect(r.offerExpiresAt!.toISOString()).toBe('2026-11-23T04:30:00.000Z');
    }
    expect(rows.every(r => r.drawStatus === 'CONFIRMED' && r.drawDecidedBy === secretary.user.id)).toBe(true);
    expect(
      await Notification.count({ where: { societyId: w.sid, templateKey: 'parking.lottery_result' } }),
    ).toBeGreaterThan(0);
    expect(
      await AuditLog.count({ where: { entityId: draw.drawRef, action: 'parking.waitlist.draw_confirmed' } }),
    ).toBe(1);
    expect(
      codeOf(await sec('post', `/parking/waitlist/draws/${draw.drawKey}/confirm`, { confirm: true })),
    ).toEqual([409, 'INVALID_STATE']);
    expect(
      codeOf(await sec('post', `/parking/waitlist/draws/${draw.drawKey}/reject`, { reason: 'Too late now' })),
    ).toEqual([409, 'INVALID_STATE']);
  });

  it('rank 1 declines: its slot goes to rank 4; lapsed offers pass to rank 5, then stay free', async () => {
    const rows = await ParkingWaitlist.findAll({
      where: { drawRef: draw.drawRef },
      order: [['drawRank', 'ASC']],
    });
    const [r1, r2, , r4, r5] = rows as [
      ParkingWaitlist,
      ParkingWaitlist,
      ParkingWaitlist,
      ParkingWaitlist,
      ParkingWaitlist,
    ];
    const ownerIdx = w.units.findIndex(u => u.id === r1.unitId);
    const dec =
      ownerIdx >= 0
        ? await owner(ownerIdx)('post', `/me/parking/waitlist/${r1.id}/decline`, { version: r1.version })
        : await admin('post', `/parking/waitlist/${r1.id}/decline`, { version: r1.version });
    expect(dec.body.data.status).toBe('DECLINED');
    const next = await entry(r4.id);
    expect([next.status, next.offeredSlotId, next.offerSource]).toEqual([
      'OFFERED',
      r1.offeredSlotId,
      'DRAW',
    ]);

    setNow('2026-11-23T05:00:00Z');
    expect((await runWaitlistOffers()).expired).toBe(3); // ranks 2, 3 and 4 (all offered on the 16th)
    const after = await Promise.all([r2.id, r5.id].map(entry));
    expect(after[0]!.status).toBe('EXPIRED');
    // rank 5 is the only WAITING rank left: it takes the first freed slot, the others stay free for the admin
    expect([after[1]!.status, after[1]!.offerSource]).toEqual(['OFFERED', 'DRAW']);
    expect(await ParkingWaitlist.count({ where: { drawRef: draw.drawRef, status: 'OFFERED' } })).toBe(1);
    expect(after[1]!.offerExpiresAt!.toISOString()).toBe('2026-11-30T05:00:00.000Z');
  });
});

describe('BR-19-58 reject and a slot allotted before confirmation', () => {
  it('reject keeps entries WAITING; a taken slot fails confirm with SLOT_ALREADY_ALLOTTED naming it', async () => {
    const c = await makeBuilding(w.c, { code: 'D' });
    const u = [await makeUnit(w.c, c.id, '0101', 1), await makeUnit(w.c, c.id, '0102', 1)];
    for (const x of u) await vehicle(w.sid, x.id, 'TWO_WHEELER');
    const s = await slot(w.sid, 'S-77', { vehicleClass: 'TWO_WHEELER' });
    const e = [];
    for (const x of u)
      e.push(
        (await admin('post', '/parking/waitlist', { unitId: x.id, vehicleClass: 'TWO_WHEELER' })).body.data
          .id,
      );
    const body = { vehicleClass: 'TWO_WHEELER', slotIds: [s.id], seedText: 'NIFTY close 20-Nov-2026' };
    const d1 = (await admin('post', '/parking/waitlist/draws', body)).body.data;
    // owners of A-flats did not take part
    expect(codeOf(await owner(0)('get', `/me/parking/draws/${d1.drawKey}`))).toEqual([404, 'DRAW_NOT_FOUND']);
    expect(
      codeOf(await sec('post', `/parking/waitlist/draws/${d1.drawKey}/reject`, { reason: 'abc' })),
    ).toEqual([400, 'VALIDATION_FAILED']);
    const rej = await sec('post', `/parking/waitlist/draws/${d1.drawKey}/reject`, {
      reason: 'Seed was not published',
    });
    expect([rej.status, rej.body.data.drawStatus]).toEqual([200, 'REJECTED']);
    const rows = await ParkingWaitlist.findAll({ where: { id: e } });
    expect(rows.every(r => r.status === 'WAITING' && r.drawStatus === 'REJECTED')).toBe(true);
    expect(rows[0]!.drawRejectReason).toBe('Seed was not published');
    expect(
      await AuditLog.count({ where: { entityId: d1.drawRef, action: 'parking.waitlist.draw_rejected' } }),
    ).toBe(1);

    // run again (no pending draw left); the slot is allotted by hand before confirmation
    const d2 = (
      await admin('post', '/parking/waitlist/draws', { ...body, seedText: 'NIFTY close 21-Nov-2026' })
    ).body.data;
    expect(d2.drawRef).not.toBe(d1.drawRef);
    await holderAllotment(w.sid, s.id, w.units[2]!.id, '2026-11-16');
    const fail = await sec('post', `/parking/waitlist/draws/${d2.drawKey}/confirm`, { confirm: true });
    expect(codeOf(fail)).toEqual([409, 'SLOT_ALREADY_ALLOTTED']);
    expect(fail.body.errors[0].slotCode).toBe('S-77');
    expect((await ParkingWaitlist.findAll({ where: { id: e } })).every(r => r.drawStatus === 'PENDING')).toBe(
      true,
    );
    // the confirm route needs parking.slots.approve
    const acc = await memberOf(w.society, 'accountant');
    expect(
      codeOf(
        await acc.c(
          'post',
          `/parking/waitlist/draws/${d2.drawKey}/reject`,
          { reason: 'No rights' },
          { headers: { 'Idempotency-Key': randomUUID() } },
        ),
      ),
    ).toEqual([403, 'PERMISSION_DENIED']);
    setParkingPorts();
  });

  it('BR-19-57 a draw whose transaction rolls back deletes its stored result file (no orphan)', async () => {
    // close the TWO_WHEELER draw the previous test left pending
    const pending = await ParkingWaitlist.findOne({
      where: { societyId: w.sid, vehicleClass: 'TWO_WHEELER', drawStatus: 'PENDING' },
    });
    if (pending)
      expect(
        (
          await sec('post', `/parking/waitlist/draws/${pending.drawRef!.replace(/\//g, '-')}/reject`, {
            reason: 'Close it first',
          })
        ).status,
      ).toBe(200);
    const s = await slot(w.sid, 'S-78', { vehicleClass: 'TWO_WHEELER' });
    const stored = () => parkingPortCalls.filter(c => c.fn === 'files.storeSystemFile');
    const before = stored().length;
    const spy = vi.spyOn(ParkingWaitlist.prototype, 'update').mockRejectedValueOnce(new Error('disk full'));
    const r = await admin('post', '/parking/waitlist/draws', {
      vehicleClass: 'TWO_WHEELER',
      slotIds: [s.id],
      seedText: 'NIFTY close 22-Nov-2026',
    });
    spy.mockRestore();
    expect(r.status).toBe(500);
    expect(stored()).toHaveLength(before + 1);
    const fileId = (stored().at(-1)!.input as { fileId: number }).fileId;
    expect(parkingPortCalls).toContainEqual(
      expect.objectContaining({ fn: 'files.deleteForRetention', input: { fileId } }),
    );
    expect(placeholderFiles.get(fileId)!.status).toBe('DELETED');
    expect(await ParkingWaitlist.count({ where: { societyId: w.sid, drawResultFileId: fileId } })).toBe(0);
    expect(
      await ParkingWaitlist.count({
        where: { societyId: w.sid, vehicleClass: 'TWO_WHEELER', drawStatus: 'PENDING' },
      }),
    ).toBe(0);
    // the same draw without the fault keeps its file
    const ok = await admin('post', '/parking/waitlist/draws', {
      vehicleClass: 'TWO_WHEELER',
      slotIds: [s.id],
      seedText: 'NIFTY close 22-Nov-2026',
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(placeholderFiles.get(ok.body.data.resultFileId)!.status).toBe('CLEAN');
  });
});

describe('draws list (README deviation) and /me/parking recentDraws', () => {
  it('lists draws newest first with class and status filters; other societies see none', async () => {
    const all = await admin('get', '/parking/waitlist/draws');
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    // d1 (rejected) was re-tagged by d2, so the list holds the confirmed FOUR_WHEELER draw and the pending TWO_WHEELER draw
    expect(all.body.pagination).toMatchObject({ page: 1, total: 2 });
    const four = all.body.data.find((d: { vehicleClass: string }) => d.vehicleClass === 'FOUR_WHEELER');
    expect(four).toEqual({
      drawRef: draw.drawRef,
      drawKey: draw.drawKey,
      algorithm: 'LOTTERY_V1',
      seedText: SEED,
      snapshotHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      drawStatus: 'CONFIRMED',
      drawnBy: { id: w.adminId, name: expect.any(String) },
      resultFileId: expect.any(Number),
      vehicleClass: 'FOUR_WHEELER',
      drawnAt: expect.any(String),
      decidedAt: expect.any(String),
      decidedBy: { id: secretary.user.id, name: expect.any(String) },
      entryCount: 5,
      slotCount: 3,
    });
    expect(all.body.data[0].drawRef > all.body.data[1].drawRef).toBe(true); // same drawnAt: newest ref first
    const pending = await admin('get', '/parking/waitlist/draws?status=PENDING');
    expect(pending.body.data.map((d: { vehicleClass: string }) => d.vehicleClass)).toEqual(['TWO_WHEELER']);
    const cls = await admin(
      'get',
      '/parking/waitlist/draws?vehicleClass=FOUR_WHEELER&status=CONFIRMED,REJECTED',
    );
    expect(cls.body.data.map((d: { drawRef: string }) => d.drawRef)).toEqual([draw.drawRef]);
    const paged = await admin('get', '/parking/waitlist/draws?limit=1&page=2');
    expect([paged.body.data.length, paged.body.pagination.total]).toEqual([1, 2]);
    expect(codeOf(await admin('get', '/parking/waitlist/draws?status=NOPE'))).toEqual([
      400,
      'VALIDATION_FAILED',
    ]);
    expect(codeOf(await admin('get', '/parking/waitlist/draws?drawRef=x'))).toEqual([
      400,
      'VALIDATION_FAILED',
    ]);
    const foreign = await otherC('get', '/parking/waitlist/draws');
    expect([foreign.status, foreign.body.data]).toEqual([200, []]);
    // residents have no admin list
    expect((await owner(1)('get', '/parking/waitlist/draws')).status).toBe(403);
  });

  it('a draw winner ALLOTTED in the last 30 days keeps the draw link on /me/parking', async () => {
    const row = (await ParkingWaitlist.findOne({ where: { drawRef: draw.drawRef, unitId: flats[1]!.id } }))!;
    const s = await slot(w.sid, 'B2-099');
    const a = await holderAllotment(w.sid, s.id, flats[1]!.id, '2026-11-16');
    await row.update({
      status: 'ALLOTTED',
      offerSource: 'DRAW',
      offeredSlotId: s.id,
      allotmentId: a.id,
      closedAt: now(),
    });
    const me = await owner(1)('get', '/me/parking', undefined);
    expect(me.status, JSON.stringify(me.body)).toBe(200);
    const unit = me.body.data.units.find((u: { unitId: number }) => u.unitId === flats[1]!.id);
    expect(unit.recentDraws).toEqual([
      {
        entryId: row.id,
        vehicleClass: 'FOUR_WHEELER',
        drawRef: draw.drawRef,
        drawKey: draw.drawKey,
        drawStatus: 'CONFIRMED',
        drawRank: row.drawRank,
        allotmentId: a.id,
        closedAt: now().toISOString(),
      },
    ]);
    expect((await owner(1)('get', `/me/parking/draws/${unit.recentDraws[0].drawKey}`)).status).toBe(200);
    // closed more than 30 days ago: the link leaves /me/parking
    await row.update({ closedAt: new Date(now().getTime() - 31 * 86_400_000) });
    const later = await owner(1)('get', '/me/parking', undefined);
    expect(later.status, JSON.stringify(later.body)).toBe(200);
    const u2 = later.body.data.units.find((u: { unitId: number }) => u.unitId === flats[1]!.id);
    expect(u2.recentDraws).toEqual([]);
  });
});
