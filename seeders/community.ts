import {
  CommunityEvent,
  EventRsvp,
  Group,
  GroupMember,
  LostFoundItem,
  MarketplaceListing,
  Post,
  PostComment,
  PostReaction,
  Resident,
  Society,
  SocietySetting,
  UnitResident,
  User,
  sequelize,
} from '../src/models';
import { addDays, addHours, istDate, now } from '../src/lib/clock';
import { chargeHeads } from '../src/modules/billing/billing.public';
import { settings } from '../src/modules/society-setup/society-setup.public';
import { systemCtx } from '../src/types/context';

/**
 * Module 26 seed (section 16): demo community content for Sky Heights (Standard or above): a pinned notice-style post, a
 * recommendation with comments and reactions, a published event with two RSVPs, a listing, an open group with members and a found item.
 * Green Park is on Starter: no community data. Uses the existing demo residents (Rajesh, Meera, Arjun). Idempotent: when Sky Heights already
 * has a community post the seeder skips the content. The per-head event fee head (`community.eventChargeHeadKey`, BR-26-34) is set to
 * FESTIVAL on every run unless the society already has a stored value, so a fresh seed can bill per-head events.
 */
export interface CommunitySeedReport {
  created: string[];
  skipped: string[];
}

/** Section 7.13 seed head used for per-head event fees in the demo. */
export const DEMO_EVENT_CHARGE_HEAD = 'FESTIVAL';
const CHARGE_HEAD_SETTING = 'community.eventChargeHeadKey';

/** Seeds the society's charge heads when missing and sets the event fee head, keeping a value an admin already stored. */
async function ensureEventChargeHead(societyId: number): Promise<boolean> {
  return sequelize.transaction(async t => {
    const stored = await SocietySetting.findOne({
      where: { societyId, settingKey: CHARGE_HEAD_SETTING },
      transaction: t,
    });
    if (stored) return false;
    if (!(await chargeHeads.findByKey(societyId, DEMO_EVENT_CHARGE_HEAD, t)))
      await chargeHeads.ensureSeeded(societyId, t);
    await settings.set(systemCtx('seed'), societyId, CHARGE_HEAD_SETTING, DEMO_EVENT_CHARGE_HEAD, t, {
      reason: 'Demo data: per-head event fees',
    });
    return true;
  });
}

const PEOPLE = { rajesh: '9820011111', meera: '9820022222', arjun: '9820033333' } as const;

/** userId and an open-link unitId of a demo user in the society (null when the user has no flat there). */
async function person(societyId: number, mobile: string): Promise<{ userId: number; unitId: number } | null> {
  const user = await User.findOne({ where: { mobile } });
  if (!user) return null;
  const resident = await Resident.findOne({ where: { societyId, userId: user.id } });
  if (!resident) return null;
  const link = await UnitResident.findOne({
    where: { residentId: resident.id, toDate: null },
    order: [['id', 'ASC']],
  });
  return link ? { userId: user.id!, unitId: Number(link.unitId) } : null;
}

export async function seedCommunity(): Promise<CommunitySeedReport> {
  const report: CommunitySeedReport = { created: [], skipped: [] };
  const sky = await Society.findOne({ where: { slug: 'sky-heights' } });
  if (!sky) {
    report.skipped.push('sky-heights (no society)');
    return report;
  }
  report.skipped.push('green-park (Starter: no community)');
  const sid = sky.id!;
  if (await ensureEventChargeHead(sid))
    report.created.push(`setting ${CHARGE_HEAD_SETTING}=${DEMO_EVENT_CHARGE_HEAD}`);
  else report.skipped.push(`setting ${CHARGE_HEAD_SETTING} (already set)`);
  if (await Post.findOne({ where: { societyId: sid }, paranoid: false })) {
    report.skipped.push('sky-heights (already seeded)');
    return report;
  }
  const [rajesh, meera, arjun] = await Promise.all([
    person(sid, PEOPLE.rajesh),
    person(sid, PEOPLE.meera),
    person(sid, PEOPLE.arjun),
  ]);
  const people = [rajesh, meera, arjun].filter(Boolean) as { userId: number; unitId: number }[];
  if (people.length < 2) {
    report.skipped.push('sky-heights (demo residents missing)');
    return report;
  }
  const a = rajesh ?? people[0]!;
  const b = meera ?? people[1]!;
  const c = arjun ?? people[people.length - 1]!;
  const at = now();
  await sequelize.transaction(async t => {
    const o = { transaction: t };
    const base = (u: { userId: number }) => ({ societyId: sid, createdBy: u.userId, updatedBy: u.userId });
    // posts
    const pinned = await Post.create(
      {
        ...base(a),
        kind: 'POST',
        category: 'GENERAL',
        authorUserId: a.userId,
        authorUnitId: a.unitId,
        body: 'Welcome to the Sky Heights community feed. Please keep posts friendly and useful; for emergencies use SOS or the guard desk.',
        status: 'PUBLISHED',
        isPinned: true,
        pinnedAt: at,
        pinnedBy: a.userId,
        publishedAt: addDays(at, -6),
        commentCount: 1,
        reactionCount: 2,
      },
      o,
    );
    const rec = await Post.create(
      {
        ...base(b),
        kind: 'POST',
        category: 'RECOMMENDATION',
        authorUserId: b.userId,
        authorUnitId: b.unitId,
        body: 'Good plumber recommendation: Ramesh fixed our kitchen leak in an hour and charged fairly. Ask me for his number.',
        status: 'PUBLISHED',
        publishedAt: addDays(at, -2),
        commentCount: 2,
        reactionCount: 1,
      },
      o,
    );
    const c1 = await PostComment.create(
      {
        ...base(c),
        postId: Number(rec.id),
        authorUserId: c.userId,
        authorUnitId: c.unitId,
        body: 'Thanks, we needed one this week.',
        status: 'PUBLISHED',
        replyCount: 1,
      } as never,
      o,
    );
    await PostComment.create(
      {
        ...base(b),
        postId: Number(rec.id),
        parentCommentId: Number(c1.id),
        authorUserId: b.userId,
        authorUnitId: b.unitId,
        body: 'Sent you his number on the intercom.',
        status: 'PUBLISHED',
      } as never,
      o,
    );
    await PostComment.create(
      {
        ...base(b),
        postId: Number(pinned.id),
        authorUserId: b.userId,
        authorUnitId: b.unitId,
        body: 'Great to have this space.',
        status: 'PUBLISHED',
      } as never,
      o,
    );
    await PostReaction.create(
      { societyId: sid, postId: Number(pinned.id), userId: b.userId, reaction: 'LIKE' } as never,
      o,
    );
    await PostReaction.create(
      { societyId: sid, postId: Number(pinned.id), userId: c.userId, reaction: 'LOVE' } as never,
      o,
    );
    await PostReaction.create(
      { societyId: sid, postId: Number(rec.id), userId: a.userId, reaction: 'THANKS' } as never,
      o,
    );
    report.created.push('2 posts (1 pinned), 3 comments, 3 reactions');
    // event with RSVPs
    const startAt = addHours(addDays(at, 10), 8);
    const ev = await CommunityEvent.create(
      {
        ...base(a),
        organiserUserId: a.userId,
        organiserUnitId: a.unitId,
        title: 'Diwali Get-together',
        description: 'Snacks, rangoli and music on the clubhouse lawn. Families welcome.',
        category: 'FESTIVAL',
        startAt,
        endAt: addHours(startAt, 3),
        venueType: 'CUSTOM',
        venueText: 'Clubhouse lawn',
        audience: 'ALL',
        capacity: 120,
        maxGuestsPerRsvp: 4,
        allowWaitlist: true,
        feeMode: 'NONE',
        status: 'PUBLISHED',
        publishedAt: addDays(at, -3),
        confirmedHeadCount: 5,
      },
      o,
    );
    await EventRsvp.create(
      {
        ...base(b),
        eventId: Number(ev.id),
        userId: b.userId,
        unitId: b.unitId,
        status: 'GOING',
        guestCount: 2,
        respondedAt: addDays(at, -2),
      } as never,
      o,
    );
    await EventRsvp.create(
      {
        ...base(c),
        eventId: Number(ev.id),
        userId: c.userId,
        unitId: c.unitId,
        status: 'GOING',
        guestCount: 1,
        respondedAt: addDays(at, -1),
      } as never,
      o,
    );
    report.created.push('event "Diwali Get-together" with 2 RSVPs');
    // listing
    await MarketplaceListing.create(
      {
        ...base(c),
        sellerUserId: c.userId,
        sellerUnitId: c.unitId,
        listingType: 'SELL',
        category: 'FURNITURE',
        title: 'Study table with drawer',
        description: 'Teak finish, 2 years old, no scratches. Pick up from the flat.',
        pricePaise: 300000,
        isNegotiable: true,
        itemCondition: 'GOOD',
        contactMode: 'FLAT_LABEL',
        status: 'ACTIVE',
        publishedAt: addDays(at, -1),
        expiresAt: addDays(at, 29),
      },
      o,
    );
    report.created.push('listing "Study table with drawer"');
    // group with members
    const g = await Group.create(
      {
        ...base(b),
        name: 'Terrace Gardeners',
        description: 'Share seeds, tips and weekend plantation drives.',
        category: 'HOBBY',
        joinPolicy: 'OPEN',
        status: 'ACTIVE',
        memberCount: 2,
      },
      o,
    );
    await GroupMember.create(
      {
        ...base(b),
        groupId: Number(g.id),
        userId: b.userId,
        unitId: b.unitId,
        role: 'ADMIN',
        status: 'ACTIVE',
        joinedAt: addDays(at, -5),
      },
      o,
    );
    await GroupMember.create(
      {
        ...base(c),
        groupId: Number(g.id),
        userId: c.userId,
        unitId: c.unitId,
        role: 'MEMBER',
        status: 'ACTIVE',
        joinedAt: addDays(at, -4),
      },
      o,
    );
    report.created.push('group "Terrace Gardeners" with 2 members');
    // lost and found
    await LostFoundItem.create(
      {
        ...base(a),
        kind: 'FOUND',
        category: 'KEYS',
        title: 'Bunch of 3 keys with blue tag',
        description: 'Found near the clubhouse gate in the evening.',
        verificationNote: 'Keychain has a small brass bell',
        happenedOn: istDate(addDays(at, -1)),
        locationText: 'Near the clubhouse gate',
        heldAtDesk: true,
        reporterUserId: a.userId,
        reporterUnitId: a.unitId,
        status: 'OPEN',
        expiresAt: addDays(at, 59),
      },
      o,
    );
    report.created.push('found item "Bunch of 3 keys with blue tag"');
  });
  return report;
}
