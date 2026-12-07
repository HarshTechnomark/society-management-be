import { addDays, now } from '../../lib/clock';
import { AgendaItem, Meeting, MeetingAttendee, sequelize } from '../../models';
import { financialYearOf, nextNumber } from '../../utils/numberSequences';
import { SERIES } from './governance.constants';
import { insertStandardAgenda, n, personNames, scopeInvitees } from './governance.meetings.core';
import { demoSocietyId, type GovernanceSeedReport } from './governance.seed';
import { governanceSettings, selectRows, societyCtx } from './governance.shared';
import { localDateOf, zonedToUtc } from './governance.time';

/**
 * Part 22.1 demo data (Sky Heights only; Green Park is STARTER): a PUBLISHED committee meeting 10 days ahead with two agenda items and the
 * seated committee invited (or the chairman and secretary when no term is seated), and an AGM DRAFT 45 days ahead with the standard agenda.
 * Idempotent: a meeting with the same title is left alone.
 */
export const SEED_COMMITTEE_TITLE = 'Monthly managing committee meeting';
export const SEED_AGM_TITLE = 'Annual general meeting';

export async function seedMeetings(): Promise<GovernanceSeedReport> {
  const report: GovernanceSeedReport = { created: [], skipped: [] };
  const demo = await demoSocietyId();
  if ('skipped' in demo) return { created: [], skipped: [demo.skipped] };
  const { societyId } = demo;
  const ctx = await societyCtx(societyId, 'seed');
  const tz = ctx.society?.timezone || 'Asia/Kolkata';
  const st = await governanceSettings(societyId);
  const at = (days: number, time: string) => zonedToUtc(localDateOf(addDays(now(), days), tz), time, tz);

  if (await Meeting.findOne({ where: { societyId, title: SEED_COMMITTEE_TITLE } }))
    report.skipped.push(`${SEED_COMMITTEE_TITLE} exists`);
  else {
    const start = at(10, '19:00');
    let invitees = await scopeInvitees(ctx, 'COMMITTEE', st);
    if (!invitees.length) {
      const officers = await selectRows<{ userId: number | string }>(
        `SELECT sm.userId FROM society_members sm JOIN roles r ON r.id = sm.roleId
          WHERE sm.societyId = :societyId AND sm.status = 'ACTIVE' AND r.key IN ('chairman', 'secretary', 'treasurer')`,
        { societyId },
      );
      const ids = officers.map(o => Number(o.userId));
      const names = await personNames(societyId, ids);
      invitees = ids.map(userId => ({
        userId,
        unitId: null,
        personName: names.get(userId) ?? 'Member',
        capacity: 'COMMITTEE' as const,
        hasVote: true,
      }));
    }
    const no = await sequelize.transaction(async t => {
      const meetingNo = await nextNumber(societyId, SERIES.meeting as never, {
        date: localDateOf(start, tz),
        prefix: 'MTG',
        transaction: t,
      });
      const m = await Meeting.create(
        {
          societyId,
          meetingNo,
          meetingType: 'COMMITTEE',
          title: SEED_COMMITTEE_TITLE,
          description: 'Regular monthly meeting of the managing committee.',
          mode: 'HYBRID',
          venue: 'Clubhouse, ground floor',
          onlineLink: 'https://meet.example.com/sky-heights-mc',
          scheduledStartAt: start,
          scheduledEndAt: new Date(start.getTime() + 2 * 3_600_000),
          status: 'PUBLISHED',
          inviteeScope: 'COMMITTEE',
          countBasis: 'MEMBER',
          financialYear: financialYearOf(localDateOf(start, tz)),
          noticeDaysRequired: st.noticeDaysCommittee,
          noticePublishedAt: now(),
          quorumRule: { ...st.quorumRules.COMMITTEE },
          createdBy: null,
          updatedBy: null,
        } as never,
        { transaction: t },
      );
      await AgendaItem.bulkCreate(
        [
          {
            seq: 1,
            title: 'Confirm the minutes of the previous committee meeting',
            requiresResolution: false,
          },
          {
            seq: 2,
            title: 'Approve quotations for repainting the A wing',
            requiresResolution: true,
            resolutionKind: 'ORDINARY',
            draftResolutionText:
              'Resolved that the lowest of the three quotations for repainting the A wing is approved.',
          },
        ].map(a => ({ societyId, meetingId: m.id, kind: 'AGENDA', ...a })) as never,
        { transaction: t },
      );
      if (invitees.length)
        await MeetingAttendee.bulkCreate(invitees.map(i => ({ societyId, meetingId: m.id, ...i })) as never, {
          transaction: t,
        });
      return `${meetingNo} (${invitees.length} invitees)`;
    });
    report.created.push(`${SEED_COMMITTEE_TITLE} ${no}`);
  }

  if (await Meeting.findOne({ where: { societyId, title: SEED_AGM_TITLE } }))
    report.skipped.push(`${SEED_AGM_TITLE} exists`);
  else {
    const start = at(45, '10:00');
    await sequelize.transaction(async t => {
      const m = await Meeting.create(
        {
          societyId,
          meetingType: 'AGM',
          title: SEED_AGM_TITLE,
          description: 'Annual general meeting of the members.',
          mode: 'IN_PERSON',
          venue: 'Society garden',
          scheduledStartAt: start,
          status: 'DRAFT',
          inviteeScope: 'ALL_MEMBERS',
          countBasis: st.defaultVoteBasis,
          agendaTemplate: 'AGM_STANDARD',
          financialYear: financialYearOf(localDateOf(start, tz)),
          createdBy: null,
          updatedBy: null,
        } as never,
        { transaction: t },
      );
      await insertStandardAgenda(ctx, m, t);
      report.created.push(`${SEED_AGM_TITLE} draft #${n(m.id)}`);
    });
  }
  return report;
}
