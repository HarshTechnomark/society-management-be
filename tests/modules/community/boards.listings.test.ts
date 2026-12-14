import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { idem } from '../../helpers/access';
import { setSetting, type World } from '../../helpers/resident';
import { featureOff } from '../../helpers/society-setup';
import { closeDb, MarketplaceListing } from '../../../src/models';
import { addDays, now, setNow } from '../../../src/lib/clock';
import { communityNotifyCalls } from '../../../src/modules/community/community.notify';
import { runBoardJob } from '../../../src/modules/community/community.boards.jobs';
import { boardsWorld, post, resetBoards, sell } from './boards.helpers';

let w: World;
beforeEach(async () => {
  await resetBoards();
  communityNotifyCalls.length = 0;
  w = await boardsWorld();
});
afterAll(async () => {
  setNow(null);
  await closeDb();
});

describe('marketplace listings (8.20)', () => {
  it('creates an ACTIVE listing with the disclaimer; residents list it, the seller sees interestCount', async () => {
    const l = await post(w.owner.c, '/community/listings', sell());
    expect(l).toMatchObject({
      status: 'ACTIVE',
      listingType: 'SELL',
      pricePaise: 300000,
      contactMode: 'FLAT_LABEL',
      interestCount: 0,
      renewCount: 0,
    });
    expect(l.disclaimer).toBeTruthy();
    expect(l.seller.unitLabel ?? l.seller.displayName).toBeTruthy();
    const list = await w.tenant.c('get', '/community/listings');
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.data.items.map((x: { id: number }) => x.id)).toEqual([l.id]);
    expect(list.body.data.items[0].interestCount).toBeNull();
    expect(list.body.data.items[0]).not.toHaveProperty('statusReason');
    const mine = await w.owner.c('get', '/community/listings?mine=true');
    expect(mine.body.data.items[0].interestCount).toBe(0);
  });

  it('T26-37 price bounds and type rules are 400 VALIDATION_FAILED', async () => {
    for (const body of [
      sell({ pricePaise: 99 }),
      sell({ pricePaise: 20_000_000_00 }),
      sell({ listingType: 'GIVEAWAY' }),
      sell({ listingType: 'WANTED', itemCondition: 'GOOD' }),
    ]) {
      const r = await w.owner.c('post', '/community/listings', body, { headers: idem() });
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.body.code).toBe('VALIDATION_FAILED');
    }
  });

  it('T26-38 a prohibited term is 422 LISTING_PROHIBITED_ITEM', async () => {
    const r = await w.owner.c('post', '/community/listings', sell({ title: 'Old air pistol for sale' }), {
      headers: idem(),
    });
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('LISTING_PROHIBITED_ITEM');
  });

  it('approval mode holds the listing for review and notifies moderators; the seller edits it', async () => {
    await setSetting(w.sid, 'community.listingApprovalMode', 'ALL');
    const l = await post(w.owner.c, '/community/listings', sell());
    expect(l.status).toBe('PENDING_REVIEW');
    expect(communityNotifyCalls.map(c => c.templateKey)).toContain('community.listing_pending_review');
    expect((await w.tenant.c('get', `/community/listings/${l.id}`)).status).toBe(404);
    const p = await w.owner.c('patch', `/community/listings/${l.id}`, {
      version: l.version,
      pricePaise: 250000,
    });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.data.pricePaise).toBe(250000);
  });

  it('T26-39 the expiry job sets EXPIRED and notifies; the third renewal is 409 LISTING_RENEW_LIMIT', async () => {
    const l = await post(w.owner.c, '/community/listings', sell());
    await MarketplaceListing.update({ expiresAt: addDays(now(), -1) }, { where: { id: l.id } });
    await runBoardJob('community:expire-listings', { societyId: w.sid });
    let row = (await MarketplaceListing.findByPk(l.id))!;
    expect(row.status).toBe('EXPIRED');
    expect(communityNotifyCalls.some(c => c.templateKey === 'community.listing_expired')).toBe(true);
    for (const expected of [200, 200, 409]) {
      row = (await MarketplaceListing.findByPk(l.id))!;
      const r = await w.owner.c(
        'post',
        `/community/listings/${l.id}/renew`,
        { version: row.version },
        { headers: idem() },
      );
      expect(r.status, JSON.stringify(r.body)).toBe(expected);
      if (expected === 409) expect(r.body.code).toBe('LISTING_RENEW_LIMIT');
      else expect(r.body.data.status).toBe('ACTIVE');
    }
  });

  it('the job sends the 3-day expiry notice once', async () => {
    const l = await post(w.owner.c, '/community/listings', sell());
    await MarketplaceListing.update({ expiresAt: addDays(now(), 2) }, { where: { id: l.id } });
    await runBoardJob('community:expire-listings', { societyId: w.sid });
    await runBoardJob('community:expire-listings', { societyId: w.sid });
    expect(communityNotifyCalls.filter(c => c.templateKey === 'community.listing_expiring')).toHaveLength(1);
  });

  it('T26-40 interest: own listing 422 SELF_ACTION, SOLD 409 LISTING_NOT_ACTIVE, twice 409 LISTING_INTEREST_SENT', async () => {
    const l = await post(w.owner.c, '/community/listings', sell({ contactMode: 'CONTACT_REQUEST' }));
    const send = (c: World['owner']['c'], id: number) =>
      c(
        'post',
        `/community/listings/${id}/interest`,
        { message: 'Is it still available?', shareMobile: true },
        { headers: idem() },
      );
    const self = await send(w.owner.c, l.id);
    expect([self.status, self.body.code]).toEqual([422, 'COMMUNITY_SELF_ACTION']);
    const ok = await send(w.tenant.c, l.id);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const call = communityNotifyCalls.find(c => c.templateKey === 'community.listing_interest')!;
    expect(call.data).toMatchObject({ listingTitle: 'Study table with drawer' });
    expect(call.data.buyerMobile).toBeTruthy();
    const again = await send(w.tenant.c, l.id);
    expect([again.status, again.body.code]).toEqual([409, 'LISTING_INTEREST_SENT']);
    expect((await MarketplaceListing.findByPk(l.id))!.interestCount).toBe(1);
    const sold = await w.owner.c(
      'post',
      `/community/listings/${l.id}/mark-sold`,
      { version: l.version },
      { headers: idem() },
    );
    expect(sold.status, JSON.stringify(sold.body)).toBe(200);
    const late = await send(w.family.c, l.id);
    expect([late.status, late.body.code]).toEqual([409, 'LISTING_NOT_ACTIVE']);
  });

  it('the contact relay needs Premium (402 FEATURE_NOT_IN_PLAN)', async () => {
    const s = await boardsWorld('STANDARD');
    const r = await s.owner.c('post', '/community/listings', sell({ contactMode: 'CONTACT_REQUEST' }), {
      headers: idem(),
    });
    expect(r.status, JSON.stringify(r.body)).toBe(402);
    expect((await s.owner.c('post', '/community/listings', sell(), { headers: idem() })).status).toBe(201);
  });

  it('marketplace off: 402 on writes and reads', async () => {
    await featureOff(w.sid, 'community.marketplace_and_classifieds');
    expect((await w.owner.c('get', '/community/listings')).status).toBe(402);
    expect((await w.owner.c('post', '/community/listings', sell(), { headers: idem() })).status).toBe(402);
  });

  it('delete removes the listing; another resident cannot edit or delete it', async () => {
    const l = await post(w.owner.c, '/community/listings', sell());
    expect(
      (
        await w.tenant.c('patch', `/community/listings/${l.id}`, {
          version: l.version,
          title: 'Mine now please',
        })
      ).status,
    ).toBe(403);
    expect((await w.tenant.c('delete', `/community/listings/${l.id}`)).status).toBe(403);
    const d = await w.owner.c('delete', `/community/listings/${l.id}`);
    expect(d.status, JSON.stringify(d.body)).toBe(204);
    expect((await w.tenant.c('get', `/community/listings/${l.id}`)).status).toBe(404);
  });

  it('T26-08 a listing of another society is 404 on every id route', async () => {
    const l = await post(w.owner.c, '/community/listings', sell({ contactMode: 'CONTACT_REQUEST' }));
    const other = await boardsWorld();
    const c = other.owner.c;
    const v = { version: l.version };
    for (const [m, p, b] of [
      ['get', `/community/listings/${l.id}`, undefined],
      ['patch', `/community/listings/${l.id}`, { ...v, title: 'Changed title' }],
      ['post', `/community/listings/${l.id}/mark-sold`, v],
      ['post', `/community/listings/${l.id}/renew`, v],
      ['post', `/community/listings/${l.id}/interest`, { message: 'Hello there' }],
      ['delete', `/community/listings/${l.id}`, undefined],
    ] as const) {
      const r = await c(m, p, b, { headers: idem() });
      expect(r.status, `${m} ${p} ${JSON.stringify(r.body)}`).toBe(404);
    }
  });
});
