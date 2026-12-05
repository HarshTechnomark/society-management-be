import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, DomesticHelp, InboxItem, Notification, closeDb } from '../../../src/models';
import { setNow } from '../../../src/lib/clock';
import { recomputeRating } from '../../../src/modules/staff/staff.reviews.service';
import { runRatingRefresh } from '../../../src/modules/staff/staff.helps.jobs';
import { staffTx } from '../../../src/modules/staff/staff.shared';
import { makeHelp, makeLink, resetStaff, staffWorld, type StaffWorld } from '../../helpers/staff';

afterAll(closeDb);

const notified = async (templateKey: string): Promise<number[]> => {
  const [a, b] = await Promise.all([
    InboxItem.findAll({ where: { templateKey }, attributes: ['userId'] }),
    Notification.findAll({ where: { templateKey }, attributes: ['userId'] }),
  ]);
  return [...new Set([...a, ...b].map(x => x.userId).filter((x): x is number => !!x))];
};

/** A link with a review (BR-20-51 shape) by the unit's owner. */
async function reviewed(
  w: StaffWorld,
  helpId: number,
  unit: number,
  stars: number,
  status: 'PENDING' | 'PUBLISHED' | 'HIDDEN',
  o: { text?: string | null; reviewedAt?: Date } = {},
) {
  const owner = w.owners[unit]!;
  const l = await makeLink(w.sid, helpId, w.units[unit]!.id, owner.userId, { addedVia: 'RESIDENT' });
  await l.update({
    ratingStars: stars,
    reviewText: o.text ?? null,
    reviewStatus: status,
    reviewedByUserId: owner.userId,
    reviewedAt: o.reviewedAt ?? new Date('2026-11-10T05:00:00Z'),
  });
  return l;
}

describe('8.14 admin reviews and BR-20-52 rating aggregate', () => {
  let w: StaffWorld;
  beforeEach(async () => {
    await resetStaff();
    w = await staffWorld('PREMIUM');
  }, 180_000);

  it('lists PENDING by default with the unit label; filters by status and help', async () => {
    const { help } = await makeHelp(w.sid, { name: 'Sunita Pawar' });
    await reviewed(w, help.id, 0, 5, 'PENDING', { text: 'Very good cook' });
    await reviewed(w, help.id, 1, 4, 'PUBLISHED');
    const r = await w.c('get', '/domestic-help/reviews');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toHaveLength(1);
    expect(r.body.data[0]).toMatchObject({
      domesticHelpId: help.id,
      helpName: 'Sunita Pawar',
      unitLabel: w.units[0]!.label,
      ratingStars: 5,
      reviewText: 'Very good cook',
      reviewStatus: 'PENDING',
      reviewModerationNote: null,
      version: 1,
    });
    expect(r.body.pagination.total).toBe(1);
    expect(
      (await w.c('get', `/domestic-help/reviews?reviewStatus=PUBLISHED&domesticHelpId=${help.id}`)).body.data,
    ).toHaveLength(1);
  });

  it('publish recomputes the aggregate ("4.50"); hide needs a note, tells the reviewer and drops it; bad transitions → 409', async () => {
    const { help } = await makeHelp(w.sid);
    const a = await reviewed(w, help.id, 0, 5, 'PENDING', { text: 'Very good cook' });
    await reviewed(w, help.id, 1, 4, 'PUBLISHED');
    const p = await w.c('post', `/domestic-help/reviews/${a.id}/publish`, { version: 1 });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.data).toMatchObject({ reviewStatus: 'PUBLISHED', version: 2 });
    await help.reload();
    expect([help.ratingAvgX100, help.ratingCount]).toEqual([450, 2]);
    expect((await w.c('get', `/domestic-help/${help.id}`)).body.data).toMatchObject({
      ratingAvg: '4.50',
      ratingCount: 2,
    });
    expect(await AuditLog.count({ where: { action: 'staff.help_link.review_published' } })).toBe(1);

    const again = await w.c('post', `/domestic-help/reviews/${a.id}/publish`, { version: 2 });
    expect(again.status).toBe(409);
    expect(JSON.stringify(again.body)).toContain('INVALID_STATE');
    expect(
      (await w.c('post', `/domestic-help/reviews/${a.id}/hide`, { note: 'no', version: 2 })).status,
    ).toBe(400);
    const stale = await w.c('post', `/domestic-help/reviews/${a.id}/hide`, {
      note: 'Personal remarks',
      version: 1,
    });
    expect(JSON.stringify(stale.body)).toContain('STALE_VERSION');
    const h = await w.c('post', `/domestic-help/reviews/${a.id}/hide`, {
      note: 'Personal remarks',
      version: 2,
    });
    expect(h.status).toBe(200);
    expect(h.body.data).toMatchObject({ reviewStatus: 'HIDDEN', reviewModerationNote: 'Personal remarks' });
    expect(await notified('staff.review_hidden')).toEqual([w.owners[0]!.userId]);
    await help.reload();
    expect([help.ratingAvgX100, help.ratingCount]).toEqual([400, 1]);
    // HIDDEN → PUBLISHED is allowed
    expect((await w.c('post', `/domestic-help/reviews/${a.id}/publish`, { version: 3 })).status).toBe(200);
  });

  it('a link without a review, or of another society → 404 REVIEW_NOT_FOUND; committee member → 403; Standard plan → 402', async () => {
    const { help } = await makeHelp(w.sid);
    const plain = await makeLink(w.sid, help.id, w.units[0]!.id, w.adminId);
    const r = await w.c('post', `/domestic-help/reviews/${plain.id}/publish`, { version: 1 });
    expect(r.status).toBe(404);
    expect(JSON.stringify(r.body)).toContain('REVIEW_NOT_FOUND');
    const other = await staffWorld('PREMIUM');
    const { help: oh } = await makeHelp(other.sid);
    const ol = await reviewed(other, oh.id, 0, 5, 'PENDING');
    const x = await w.c('post', `/domestic-help/reviews/${ol.id}/hide`, { note: 'Testing it', version: 1 });
    expect(x.status).toBe(404);
    expect(JSON.stringify(x.body)).toContain('REVIEW_NOT_FOUND');
    const mine = await reviewed(w, help.id, 1, 4, 'PENDING');
    expect(
      (await w.committee.c('post', `/domestic-help/reviews/${mine.id}/publish`, { version: 1 })).status,
    ).toBe(403);
    await resetStaff();
    const s = await staffWorld('STANDARD');
    expect((await s.c('get', '/domestic-help/reviews')).status).toBe(402);
  });

  it('BR-20-52 window: rating-refresh drops reviews older than 365 days; recompute is half-up ("4.33") and idempotent', async () => {
    const { help } = await makeHelp(w.sid);
    await reviewed(w, help.id, 0, 5, 'PUBLISHED');
    await reviewed(w, help.id, 1, 4, 'PUBLISHED');
    await reviewed(w, help.id, 2, 4, 'PUBLISHED', { reviewedAt: new Date('2025-12-01T05:00:00Z') });
    expect(await staffTx(t => recomputeRating(t, help.id))).toBe(true);
    await help.reload();
    expect([help.ratingAvgX100, help.ratingCount]).toEqual([433, 3]);
    expect(await staffTx(t => recomputeRating(t, help.id))).toBe(false);
    setNow('2026-12-05T04:30:00Z');
    expect(await runRatingRefresh()).toBe(1);
    const h = await DomesticHelp.findByPk(help.id);
    expect([h!.ratingAvgX100, h!.ratingCount]).toEqual([450, 2]);
    expect(await runRatingRefresh()).toBe(0);
  });
});
