import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { idem } from '../../helpers/access';
import type { World } from '../../helpers/resident';
import { closeDb, LostFoundItem } from '../../../src/models';
import { addDays, istDate, now } from '../../../src/lib/clock';
import { communityNotifyCalls } from '../../../src/modules/community/community.notify';
import { runBoardJob } from '../../../src/modules/community/community.boards.jobs';
import { boardsWorld, found, post, resetBoards } from './boards.helpers';

let w: World;
beforeEach(async () => {
  await resetBoards();
  communityNotifyCalls.length = 0;
  w = await boardsWorld();
});
afterAll(closeDb);

const today = () => istDate(now());
const item = (o: Record<string, unknown> = {}) => found({ happenedOn: today(), ...o });

describe('lost and found (8.22)', () => {
  it('reports a found item; the verification note is for the reporter only; desk filter works', async () => {
    const i = await post(w.owner.c, '/community/lost-found', item());
    expect(i).toMatchObject({
      status: 'OPEN',
      heldAtDesk: true,
      verificationNote: 'Brass bell on the ring',
      locationText: 'Near the gate',
    });
    const seen = await w.tenant.c('get', `/community/lost-found/${i.id}`);
    expect(seen.status).toBe(200);
    expect(seen.body.data.verificationNote).toBeNull();
    const desk = await w.tenant.c('get', '/community/lost-found?heldAtDesk=true');
    expect(desk.body.data.items.map((x: { id: number }) => x.id)).toEqual([i.id]);
  });

  it('validation: date older than 60 days, a future date and LOST with heldAtDesk are 400', async () => {
    for (const body of [
      item({ happenedOn: istDate(addDays(now(), -61)) }),
      item({ happenedOn: istDate(addDays(now(), 2)) }),
      item({ kind: 'LOST' }),
    ]) {
      const r = await w.owner.c('post', '/community/lost-found', body, { headers: idem() });
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
  });

  it('T26-44 two claims: first CLAIM_PENDING, second 409 LOSTFOUND_CLAIM_PENDING; accept then returned', async () => {
    const i = await post(w.owner.c, '/community/lost-found', item());
    const claim = (c: World['owner']['c']) =>
      c(
        'post',
        `/community/lost-found/${i.id}/claim`,
        { message: 'Those are my keys, bell on the ring' },
        { headers: idem() },
      );
    const self = await claim(w.owner.c);
    expect([self.status, self.body.code]).toEqual([422, 'COMMUNITY_SELF_ACTION']);
    const a = await claim(w.tenant.c);
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(a.body.data.status).toBe('CLAIM_PENDING');
    expect(communityNotifyCalls.map(c => c.templateKey)).toContain('community.lostfound_claim');
    const b = await claim(w.family.c);
    expect([b.status, b.body.code]).toEqual([409, 'LOSTFOUND_CLAIM_PENDING']);
    const byReporter = (await w.owner.c('get', `/community/lost-found/${i.id}`)).body.data;
    expect(byReporter.claimMessage).toBe('Those are my keys, bell on the ring');
    expect(byReporter.counterparty).toBeTruthy();
    const acc = await w.owner.c(
      'post',
      `/community/lost-found/${i.id}/claim/accept`,
      { version: byReporter.version },
      { headers: idem() },
    );
    expect(acc.status, JSON.stringify(acc.body)).toBe(200);
    expect(acc.body.data.status).toBe('CLAIM_ACCEPTED');
    const ret = await w.owner.c(
      'post',
      `/community/lost-found/${i.id}/returned`,
      { version: acc.body.data.version },
      { headers: idem() },
    );
    expect(ret.status, JSON.stringify(ret.body)).toBe(200);
    expect(ret.body.data.status).toBe('RETURNED');
    expect(communityNotifyCalls.map(c => c.templateKey)).toContain('community.lostfound_closed');
  });

  it('D23 the committee marks a FOUND desk item returned with a pending claim, or an open found item; residents and LOST items still need an accepted claim', async () => {
    // a desk item with a claim pending (browser test MEDIUM-2)
    const desk = await post(w.owner.c, '/community/lost-found', item());
    await w.tenant.c(
      'post',
      `/community/lost-found/${desk.id}/claim`,
      { message: 'Mine, blue tag' },
      { headers: idem() },
    );
    let v = (await LostFoundItem.findByPk(desk.id))!.version;
    const byReporter = await w.owner.c(
      'post',
      `/community/lost-found/${desk.id}/returned`,
      { version: v },
      { headers: idem() },
    );
    expect([byReporter.status, byReporter.body.code]).toEqual([409, 'INVALID_STATE']);
    communityNotifyCalls.length = 0;
    const r = await w.c(
      'post',
      `/community/lost-found/${desk.id}/returned`,
      { version: v, note: 'Collected by Tara N. at the desk' },
      { headers: idem() },
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.status).toBe('RETURNED');
    const done = (await LostFoundItem.findByPk(desk.id))!;
    expect(done.resolvedAt).not.toBeNull();
    expect(done.counterpartyUserId).toBeNull(); // the waiting claim is closed, not accepted
    const sent = communityNotifyCalls.find(c => c.templateKey === 'community.lostfound_closed')!;
    expect(sent.recipients).toEqual(expect.arrayContaining([w.owner.user.id, w.tenant.user.id]));
    expect(sent.data).toMatchObject({ note: 'Collected by Tara N. at the desk' });

    // an open found item that is not at the desk
    const open = await post(
      w.owner.c,
      '/community/lost-found',
      item({ heldAtDesk: false, title: 'A blue umbrella' }),
    );
    v = (await LostFoundItem.findByPk(open.id))!.version;
    const byTenant = await w.tenant.c(
      'post',
      `/community/lost-found/${open.id}/returned`,
      { version: v },
      { headers: idem() },
    );
    expect(byTenant.status).toBe(403);
    const ok = await w.c(
      'post',
      `/community/lost-found/${open.id}/returned`,
      { version: v },
      { headers: idem() },
    );
    expect([ok.status, ok.body.data?.status]).toEqual([200, 'RETURNED']);

    // a found item off the desk with a claim pending stays with the two residents
    const pending = await post(
      w.owner.c,
      '/community/lost-found',
      item({ heldAtDesk: false, title: 'A red water bottle' }),
    );
    await w.tenant.c(
      'post',
      `/community/lost-found/${pending.id}/claim`,
      { message: 'Mine, blue tag' },
      { headers: idem() },
    );
    v = (await LostFoundItem.findByPk(pending.id))!.version;
    expect(
      (await w.c('post', `/community/lost-found/${pending.id}/returned`, { version: v }, { headers: idem() }))
        .status,
    ).toBe(409);

    // a LOST item: only after an accepted claim
    const lost = await post(
      w.owner.c,
      '/community/lost-found',
      item({ kind: 'LOST', heldAtDesk: false, title: 'My grey wallet' }),
    );
    v = (await LostFoundItem.findByPk(lost.id))!.version;
    expect(
      (await w.c('post', `/community/lost-found/${lost.id}/returned`, { version: v }, { headers: idem() }))
        .status,
    ).toBe(409);
  });

  it('reject reopens the item; the claimant can withdraw a pending claim', async () => {
    const i = await post(w.owner.c, '/community/lost-found', item());
    await w.tenant.c(
      'post',
      `/community/lost-found/${i.id}/claim`,
      { message: 'Mine for sure' },
      { headers: idem() },
    );
    let v = (await LostFoundItem.findByPk(i.id))!.version;
    const rej = await w.owner.c(
      'post',
      `/community/lost-found/${i.id}/claim/reject`,
      { version: v, note: 'Wrong tag' },
      { headers: idem() },
    );
    expect(rej.body.data.status).toBe('OPEN');
    await w.family.c(
      'post',
      `/community/lost-found/${i.id}/claim`,
      { message: 'Mine for sure' },
      { headers: idem() },
    );
    v = (await LostFoundItem.findByPk(i.id))!.version;
    const wd = await w.family.c(
      'post',
      `/community/lost-found/${i.id}/claim/withdraw`,
      { version: v },
      { headers: idem() },
    );
    expect(wd.status, JSON.stringify(wd.body)).toBe(200);
    expect(wd.body.data.status).toBe('OPEN');
    v = (await LostFoundItem.findByPk(i.id))!.version;
    const notMine = await w.tenant.c(
      'post',
      `/community/lost-found/${i.id}/close`,
      { version: v },
      { headers: idem() },
    );
    expect(notMine.status).toBe(403);
    const close = await w.owner.c(
      'post',
      `/community/lost-found/${i.id}/close`,
      { version: v },
      { headers: idem() },
    );
    expect(close.body.data.status).toBe('CLOSED');
  });

  it('the expiry job closes an OPEN item past expiresAt as EXPIRED', async () => {
    const i = await post(w.owner.c, '/community/lost-found', item());
    await LostFoundItem.update({ expiresAt: addDays(now(), -1) }, { where: { id: i.id } });
    await runBoardJob('community:lostfound-expire', { societyId: w.sid });
    expect((await LostFoundItem.findByPk(i.id))!.status).toBe('EXPIRED');
  });

  it('T26-08 an item of another society is 404', async () => {
    const i = await post(w.owner.c, '/community/lost-found', item());
    const o = (await boardsWorld()).owner.c;
    for (const [m, p, b] of [
      ['get', `/community/lost-found/${i.id}`, undefined],
      ['patch', `/community/lost-found/${i.id}`, { version: 1, title: 'Other title' }],
      ['post', `/community/lost-found/${i.id}/claim`, { message: 'Mine for sure' }],
      ['post', `/community/lost-found/${i.id}/claim/accept`, { version: 1 }],
      ['post', `/community/lost-found/${i.id}/returned`, { version: 1 }],
      ['delete', `/community/lost-found/${i.id}`, undefined],
    ] as const) {
      const r = await o(m, p, b, { headers: idem() });
      expect(r.status, `${m} ${p} ${JSON.stringify(r.body)}`).toBe(404);
    }
  });
});
