import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { ChargeHead, Post, Society, SocietySetting, closeDb } from '../../../src/models';
import { DEMO_EVENT_CHARGE_HEAD, seedCommunity } from '../../../seeders/community';
import { defaultEventPorts } from '../../../src/modules/community/community.events.ports';
import { resetResident, residentWorld, setSetting } from '../../helpers/resident';

afterAll(closeDb);
beforeEach(resetResident);

const KEY = 'community.eventChargeHeadKey';
const stored = async (societyId: number) =>
  (await SocietySetting.findOne({ where: { societyId, settingKey: KEY } }))?.valueJson ?? null;

describe('module 26 demo seeder: event charge head (BR-26-34)', () => {
  it('seeds the charge heads and sets FESTIVAL on a fresh society, idempotently', async () => {
    const w = await residentWorld('PREMIUM');
    await Society.update({ slug: 'sky-heights' }, { where: { id: w.sid } });
    expect(await ChargeHead.count({ where: { societyId: w.sid } })).toBe(0);

    const r = await seedCommunity();
    expect(r.created).toContain(`setting ${KEY}=${DEMO_EVENT_CHARGE_HEAD}`);
    expect(await stored(w.sid)).toBe('FESTIVAL');
    expect(await defaultEventPorts.money.headUsable(w.sid, 'FESTIVAL')).toBe(true);

    const again = await seedCommunity();
    expect(again.created).not.toContain(`setting ${KEY}=${DEMO_EVENT_CHARGE_HEAD}`);
    expect(again.skipped).toContain(`setting ${KEY} (already set)`);
    expect(await SocietySetting.count({ where: { societyId: w.sid, settingKey: KEY } })).toBe(1);
  });

  it('sets the head even when the community posts already exist', async () => {
    const w = await residentWorld('PREMIUM');
    await Society.update({ slug: 'sky-heights' }, { where: { id: w.sid } });
    await Post.create({
      societyId: w.sid,
      kind: 'POST',
      category: 'GENERAL',
      authorUserId: w.owner.user.id,
      authorUnitId: w.a101.id,
      body: 'Already here',
      status: 'PUBLISHED',
      createdBy: w.owner.user.id,
      updatedBy: w.owner.user.id,
    } as never);
    const r = await seedCommunity();
    expect(r.skipped).toContain('sky-heights (already seeded)');
    expect(await stored(w.sid)).toBe('FESTIVAL');
  });

  it('keeps a value an admin already set', async () => {
    const w = await residentWorld('PREMIUM');
    await Society.update({ slug: 'sky-heights' }, { where: { id: w.sid } });
    await setSetting(w.sid, KEY, 'EVENT_FEE');
    const r = await seedCommunity();
    expect(r.skipped).toContain(`setting ${KEY} (already set)`);
    expect(await stored(w.sid)).toBe('EVENT_FEE');
  });
});
