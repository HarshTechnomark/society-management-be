import { Op } from 'sequelize';
import { now } from '../../lib/clock';
import {
  AgendaItem,
  Election,
  Meeting,
  MeetingAttendee,
  Poll,
  PollOption,
  Resident,
  Resolution,
  Role,
  sequelize,
  Society,
  SocietyMember,
  Unit,
  UnitResident,
  User,
} from '../../models';
import { financialYearOf, nextNumber } from '../../utils/numberSequences';
import { usersWithPermission } from '../access-control/access-control.public';
import { writeRoll } from './governance.elections.officer';
import { openLocked } from './governance.polls.core';
import { labelKeyOf, minutesHashOf } from './governance.rules';
import { governanceSettings, govTx, societyCtx } from './governance.shared';
import { systemCtx } from '../../types/context';
import { syncMembership } from '../residents/residents.sync';

/**
 * Section 16 demo data, SKELETON. Only `sky-heights` (PREMIUM) gets governance rows: Green Park is STARTER (every route answers 402). Parts add
 * their seeders with one line each in `seeders/governance.ts` (`GOVERNANCE_SEEDERS`), in this order: foundation `voterLogins` (below), 22.1
 * `meetings` (a PUBLISHED committee meeting with agenda, an AGM draft), 22.2 `conduct` (a CLOSED meeting with resolutions, approved minutes,
 * two action items), 22.3 `polls` (one OPEN informal poll, OWNERS, UNIT basis), 22.4 `elections` (one election in NOMINATIONS_OPEN; it
 * blocks a new one with `409 ELECTION_ALREADY_ACTIVE`). Development only; every seeder is idempotent.
 */
export interface GovernanceSeedReport {
  created: string[];
  skipped: string[];
}

export async function demoSocietyId(): Promise<{ societyId: number } | { skipped: string }> {
  if (process.env.NODE_ENV === 'production') return { skipped: 'production' };
  const society = await Society.findOne({ where: { slug: 'sky-heights' } });
  return society ? { societyId: society.id! } : { skipped: 'sky-heights missing' };
}

/** Three more Sky Heights owners who can sign in (OTP on their mobile), so a contested election and a real roll can be tested. */
export const VOTER_LOGIN_FLATS = ['A-101', 'B-101', 'C-101'] as const;

export async function seedVoterLogins(): Promise<GovernanceSeedReport> {
  const report: GovernanceSeedReport = { created: [], skipped: [] };
  const demo = await demoSocietyId();
  if ('skipped' in demo) return { created: [], skipped: [demo.skipped] };
  const { societyId } = demo;
  for (const label of VOTER_LOGIN_FLATS) {
    const unit = await Unit.findOne({ where: { societyId, label } });
    const link = unit
      ? await UnitResident.findOne({
          where: { societyId, unitId: unit.id, relation: 'OWNER', toDate: { [Op.is]: null } },
          order: [['id', 'ASC']],
        })
      : null;
    const resident = link ? await Resident.findByPk(link.residentId) : null;
    if (!resident || !resident.mobile) {
      report.skipped.push(`${label}: no owner with a mobile`);
      continue;
    }
    if (resident.userId) {
      report.skipped.push(`${label}: ${resident.name} already signs in`);
      continue;
    }
    await sequelize.transaction(async t => {
      const user =
        (await User.findOne({ where: { mobile: resident.mobile }, transaction: t })) ??
        (await User.create(
          {
            mobile: resident.mobile,
            name: resident.name,
            status: 'ACTIVE',
            mobileVerifiedAt: now(),
          } as never,
          { transaction: t },
        ));
      await resident.update({ userId: user.id! }, { transaction: t });
      if (!link!.canLogin) await link!.update({ canLogin: true }, { transaction: t });
      await syncMembership(systemCtx('seed'), t, resident.id!, { societyId });
    });
    report.created.push(`${label}: ${resident.name} (${resident.mobile})`);
  }
  return report;
}

/**
 * 22.2: a CLOSED Sky Heights committee meeting held 10 days ago with attendance, two resolutions (one passed, one failed), APPROVED minutes
 * (content hash, resolutions locked) and two open action items. Rows are inserted directly (no approval request, no PDF). Idempotent by title.
 */
export const SEED_CONDUCT_TITLE = 'Managing committee meeting: lift and painting';
export async function seedConduct(): Promise<GovernanceSeedReport> {
  const demo = await demoSocietyId();
  if ('skipped' in demo) return { created: [], skipped: [demo.skipped] };
  const { societyId } = demo;
  if (await Meeting.findOne({ where: { societyId, title: SEED_CONDUCT_TITLE } }))
    return { created: [], skipped: [`meeting "${SEED_CONDUCT_TITLE}" exists`] };
  const roles = await Role.findAll({
    where: { key: ['chairman', 'secretary', 'treasurer', 'committee_member'] },
  });
  const roleKeyOf = new Map(roles.map(r => [Number(r.id), r.key]));
  const committee = (
    await SocietyMember.findAll({
      where: { societyId, status: 'ACTIVE', roleId: roles.map(r => Number(r.id)) },
      order: [['id', 'ASC']],
    })
  ).map(sm => ({ userId: Number(sm.userId), roleKey: roleKeyOf.get(Number(sm.roleId)) ?? '' }));
  if (committee.length < 2) return { created: [], skipped: ['conduct: fewer than two committee members'] };
  const names = new Map(
    (await User.findAll({ where: { id: committee.map(c => c.userId) } })).map(u => [
      u.id!,
      u.name ?? 'Member',
    ]),
  );
  const secretary = committee.find(c => c.roleKey === 'secretary') ?? committee[0]!;
  const chairman = committee.find(c => c.roleKey === 'chairman') ?? committee[0]!;
  const day = 86_400_000;
  const startAt = new Date(now().getTime() - 10 * day);
  const closedAt = new Date(startAt.getTime() + 2 * 3_600_000);
  const ymd = (d: Date) => new Date(d.getTime() + 5.5 * 3_600_000).toISOString().slice(0, 10);
  await sequelize.transaction(async t => {
    const meetingNo = await nextNumber(societyId, 'MEETING', {
      date: startAt,
      prefix: 'MTG',
      transaction: t,
    });
    const m = await Meeting.create(
      {
        societyId,
        meetingNo,
        meetingType: 'COMMITTEE',
        title: SEED_CONDUCT_TITLE,
        mode: 'IN_PERSON',
        venue: 'Society office, A wing ground floor',
        scheduledStartAt: startAt,
        status: 'CLOSED',
        inviteeScope: 'COMMITTEE',
        countBasis: 'MEMBER',
        financialYear: financialYearOf(startAt),
        quorumRule: { rule: 'MAJORITY' },
        noticeDaysRequired: 3,
        noticePublishedAt: new Date(startAt.getTime() - 5 * day),
        startedAt: startAt,
        closedAt,
        eligibleCount: committee.length,
        quorumRequired: Math.floor(committee.length / 2) + 1,
        quorumReachedAt: startAt,
        minutesDueBy: ymd(new Date(closedAt.getTime() + 30 * day)),
        createdBy: secretary.userId,
        updatedBy: secretary.userId,
      } as never,
      { transaction: t },
    );
    const rows = [];
    for (const [i, c] of committee.entries())
      rows.push(
        await MeetingAttendee.create(
          {
            societyId,
            meetingId: m.id,
            userId: c.userId,
            personName: names.get(c.userId) ?? 'Member',
            capacity: 'COMMITTEE',
            rsvp: 'YES',
            attendance: i < committee.length - 1 || committee.length < 3 ? 'PRESENT' : 'APOLOGY',
            attendanceMode: i < committee.length - 1 || committee.length < 3 ? 'IN_PERSON' : null,
            attendanceSource: i < committee.length - 1 || committee.length < 3 ? 'MANUAL' : null,
            checkedInAt: i < committee.length - 1 || committee.length < 3 ? startAt : null,
            countsForQuorum: i < committee.length - 1 || committee.length < 3,
            createdBy: secretary.userId,
            updatedBy: secretary.userId,
          } as never,
          { transaction: t },
        ),
      );
    const present = rows.filter(r => r.attendance === 'PRESENT').length;
    const lift = await AgendaItem.create(
      {
        societyId,
        meetingId: m.id,
        kind: 'AGENDA',
        seq: 1,
        title: 'Annual maintenance contract for the lifts',
        outcome: 'RESOLVED',
        requiresResolution: true,
        resolutionKind: 'ORDINARY',
        draftResolutionText: 'Resolved that the lift AMC is renewed.',
        notes: 'Two quotes were compared; the current vendor matched the lower price.',
        createdBy: secretary.userId,
        updatedBy: secretary.userId,
      } as never,
      { transaction: t },
    );
    const paint = await AgendaItem.create(
      {
        societyId,
        meetingId: m.id,
        kind: 'AGENDA',
        seq: 2,
        title: 'Repainting of the B wing staircase',
        outcome: 'RESOLVED',
        requiresResolution: true,
        resolutionKind: 'ORDINARY',
        draftResolutionText: 'Resolved that the B wing staircase is repainted this year.',
        notes: 'Members asked to wait for the monsoon to end.',
        createdBy: secretary.userId,
        updatedBy: secretary.userId,
      } as never,
      { transaction: t },
    );
    const resolutions = [];
    for (const [item, text, vf, va] of [
      [
        lift,
        'Resolved that the annual maintenance contract for both lifts is renewed with the current vendor at Rs 84,000 a year.',
        present,
        0,
      ],
      [
        paint,
        'Resolved that the B wing staircase is repainted in December at a cost not exceeding Rs 60,000.',
        1,
        Math.max(1, present - 1),
      ],
    ] as const) {
      const resolutionNo = await nextNumber(societyId, 'RESOLUTION', {
        date: startAt,
        prefix: 'RES',
        transaction: t,
      });
      resolutions.push(
        await Resolution.create(
          {
            societyId,
            meetingId: m.id,
            agendaItemId: item.id,
            resolutionNo,
            resolutionKind: 'ORDINARY',
            text,
            proposerAttendeeId: rows[0]!.id,
            seconderAttendeeId: rows[1]?.id ?? null,
            votesFor: vf,
            votesAgainst: va,
            votesAbstain: 0,
            votingPresent: present,
            status: vf > va ? 'PASSED' : 'FAILED',
            decidedAt: new Date(startAt.getTime() + 3_600_000),
            isLocked: true,
            createdBy: secretary.userId,
            updatedBy: secretary.userId,
          } as never,
          { transaction: t },
        ),
      );
    }
    const minutesText = [
      `## Minutes of the managing committee meeting ${meetingNo}`,
      '',
      `Present: ${rows
        .filter(r => r.attendance === 'PRESENT')
        .map(r => r.personName)
        .join(', ')}`,
      '',
      ...resolutions.map(r => `- ${r.resolutionNo}: ${r.text} (${r.status})`),
    ].join('\n');
    await m.update(
      {
        minutesStatus: 'APPROVED',
        minutesText,
        minutesApprovedAt: new Date(closedAt.getTime() + 3 * day),
        minutesApprovedBy: chairman.userId === secretary.userId ? null : chairman.userId,
        minutesContentHash: minutesHashOf({
          meetingNo,
          minutesText,
          resolutions: resolutions.map(r => ({
            resolutionNo: r.resolutionNo,
            votesFor: Number(r.votesFor),
            votesAgainst: Number(r.votesAgainst),
            votesAbstain: 0,
            status: r.status,
          })),
          present,
        }),
      } as never,
      { transaction: t },
    );
    for (const [title, owner, days] of [
      ['Sign the lift AMC renewal and file it', secretary.userId, 5],
      ['Collect two more painting quotes for the B wing', chairman.userId, 20],
    ] as const)
      await AgendaItem.create(
        {
          societyId,
          meetingId: m.id,
          kind: 'ACTION',
          seq: 0,
          title,
          parentItemId: title.includes('lift') ? lift.id : paint.id,
          ownerUserId: owner,
          dueDate: ymd(new Date(now().getTime() + days * day)),
          actionStatus: 'OPEN',
          createdBy: secretary.userId,
          updatedBy: secretary.userId,
        } as never,
        { transaction: t },
      );
  });
  return {
    created: [`meeting "${SEED_CONDUCT_TITLE}" (CLOSED, 2 resolutions, approved minutes, 2 action items)`],
    skipped: [],
  };
}

/** 22.3: one OPEN informal poll at Sky Heights (OWNERS, one vote per flat, named, results after close), roll frozen like the open job. */
export const SEED_POLL_TITLE = 'Install CCTV cameras at both gates?';
export async function seedPolls(): Promise<GovernanceSeedReport> {
  const demo = await demoSocietyId();
  if ('skipped' in demo) return { created: [], skipped: [demo.skipped] };
  const { societyId } = demo;
  if (await Poll.findOne({ where: { societyId, title: SEED_POLL_TITLE } }))
    return { created: [], skipped: [`poll "${SEED_POLL_TITLE}" exists`] };
  const ctx = await societyCtx(societyId, 'seed');
  const st = await governanceSettings(societyId);
  const at = now();
  const opened = await govTx(async t => {
    const p = await Poll.create(
      {
        societyId,
        title: SEED_POLL_TITLE,
        description: 'Quotation of Rs 1,85,000 for 8 cameras with 30-day recording. One vote per flat.',
        audience: 'OWNERS',
        voteBasis: 'UNIT',
        status: 'SCHEDULED',
        opensAt: at,
        closesAt: new Date(at.getTime() + 7 * 86_400_000),
        createdBy: null,
        updatedBy: null,
      } as never,
      { transaction: t },
    );
    const labels = ['Yes', 'No', 'Abstain'];
    await PollOption.bulkCreate(
      labels.map((label, i) => ({
        societyId,
        pollId: p.id,
        seq: i + 1,
        label,
        labelKey: labelKeyOf(label),
        isAbstain: label === 'Abstain',
      })) as never,
      { transaction: t },
    );
    return openLocked(ctx, p, st, t);
  });
  return opened
    ? { created: [`poll "${SEED_POLL_TITLE}" (OPEN for 7 days)`], skipped: [] }
    : { created: [], skipped: ['poll: no eligible voters'] };
}

// ------------------------------------------------------------------ 22.4 elections
/**
 * One Sky Heights election in NOMINATIONS_OPEN (announced, roll built from the owners, nominations open for three days, polling in nine
 * days). The officer is a member who can open elections and is not an owner on the roll (secretary or auditor first). Idempotent: skipped
 * when the society already has an election.
 */
export async function seedElections(): Promise<GovernanceSeedReport> {
  const demo = await demoSocietyId();
  if ('skipped' in demo) return { created: [], skipped: [demo.skipped] };
  const { societyId } = demo;
  if (await Election.findOne({ where: { societyId }, paranoid: false }))
    return { created: [], skipped: ['an election exists'] };
  const viewers = await usersWithPermission(societyId, 'governance.elections.view');
  const owners = new Set(
    (await Resident.findAll({ where: { societyId }, attributes: ['userId'] }))
      .map(r => r.userId)
      .filter(Boolean),
  );
  const officer = viewers.find(id => !owners.has(id)) ?? viewers[0];
  if (!officer) return { created: [], skipped: ['no member can be the returning officer'] };
  const ctx = await societyCtx(societyId, 'seed');
  const g = await governanceSettings(societyId);
  const h = (x: number) => new Date(now().getTime() + x * 3_600_000);
  const name = await sequelize.transaction(async t => {
    const e = await Election.create(
      {
        societyId,
        title: 'Managing committee election 2027',
        description: 'Election of the managing committee for 2027 to 2032.',
        status: 'ANNOUNCED',
        totalSeats: 3,
        seatCategories: [{ key: 'GENERAL', label: 'General', seats: 3 }],
        returningOfficerUserId: officer,
        voterRules: {
          audience: 'OWNERS',
          voteBasis: 'UNIT',
          duesCleared: false,
          maxDuesPaise: g.maxDuesPaise,
        },
        candidateRules: {
          ownersOnly: true,
          duesCleared: false,
          maxDuesPaise: g.maxDuesPaise,
          minOwnershipMonths: 0,
          onePerFlat: true,
          residingOnly: false,
        },
        voteBasis: 'UNIT',
        proxyAllowed: g.proxyElections,
        announcedAt: h(-26),
        nominationsOpenAt: h(-1),
        nominationsCloseAt: h(72),
        scrutinyEndsAt: h(120),
        withdrawalDeadlineAt: h(168),
        pollingOpensAt: h(216),
        pollingClosesAt: h(226),
        createdBy: null,
        updatedBy: null,
      } as never,
      { transaction: t },
    );
    const roll = await writeRoll(ctx, e, t);
    await e.update(
      { status: 'NOMINATIONS_OPEN', rollHash: roll.rollHash, eligibleCount: roll.eligible } as never,
      { transaction: t },
    );
    return `${e.title} (NOMINATIONS_OPEN, ${roll.eligible} flats on the roll)`;
  });
  return { created: [name], skipped: [] };
}
