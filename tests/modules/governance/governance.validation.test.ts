import { describe, expect, it } from 'vitest';
import * as base from '../../../src/modules/governance/governance.validation';
import * as mt from '../../../src/modules/governance/governance.meetings.validation';
import * as cd from '../../../src/modules/governance/governance.conduct.validation';
import * as pl from '../../../src/modules/governance/governance.polls.validation';
import * as el from '../../../src/modules/governance/governance.elections.validation';

const ok = (schema: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  schema.safeParse(v).success;
const start = '2026-12-21T13:30:00.000Z';

describe('section 8 validation: strict schemas', () => {
  it('ids, paging, unknown keys', () => {
    expect(ok(base.idParam, { id: '12' })).toBe(true);
    expect(ok(base.idParam, { id: '012' })).toBe(false);
    expect(ok(base.idParam, { id: '1', x: '2' })).toBe(false);
    expect(mt.meetingList.parse({})).toMatchObject({ page: 1, limit: 20 });
    expect(ok(mt.meetingList, { limit: '101' })).toBe(false);
    expect(ok(mt.meetingList, { status: 'DRAFT,PUBLISHED', financialYear: '2026-27' })).toBe(true);
    expect(ok(mt.meetingList, { surprise: '1' })).toBe(false);
  });
  it('8.2 meetings', () => {
    const m = {
      meetingType: 'COMMITTEE',
      title: 'December committee',
      mode: 'IN_PERSON',
      scheduledStartAt: start,
    };
    expect(mt.meetingCreate.parse(m)).toMatchObject({ agendaTemplate: 'NONE' });
    expect(ok(mt.meetingCreate, { ...m, agendaTemplate: 'AGM_STANDARD' })).toBe(false);
    expect(ok(mt.meetingCreate, { ...m, meetingType: 'AGM', agendaTemplate: 'AGM_STANDARD' })).toBe(true);
    expect(ok(mt.meetingCreate, { ...m, meetingType: 'SUB_COMMITTEE' })).toBe(false);
    expect(ok(mt.meetingCreate, { ...m, meetingType: 'SUB_COMMITTEE', inviteeUserIds: [3, 4] })).toBe(true);
    expect(ok(mt.meetingCreate, { ...m, onlineLink: 'http://meet.example.com' })).toBe(false);
    expect(ok(mt.meetingCreate, { ...m, scheduledEndAt: '2026-12-21T13:00:00.000Z' })).toBe(false);
    expect(ok(mt.meetingCreate, { ...m, title: 'ab' })).toBe(false);
    expect(ok(mt.meetingPublish, { version: 1, shortNoticeReason: 'short' })).toBe(false);
    expect(ok(mt.meetingCancel, { version: 1, reason: 'Chairman unavailable that day' })).toBe(true);
    expect(ok(mt.rsvp, { rsvp: 'PENDING' })).toBe(false);
    expect(ok(mt.peoplePicker, { purpose: 'ELECTION_SPONSOR', refId: '4' })).toBe(true);
    expect(ok(mt.memberPicker, { purpose: 'ELECTION_SPONSOR', refId: '4' })).toBe(false); // 22.4 sponsors route
  });
  it('8.3 agenda and attendance', () => {
    expect(ok(mt.agendaCreate, { title: 'Painting quotes' })).toBe(true);
    expect(ok(mt.agendaCreate, { title: 'Painting quotes', requiresResolution: true })).toBe(false);
    expect(
      ok(mt.agendaCreate, {
        title: 'Painting quotes',
        requiresResolution: true,
        resolutionKind: 'ORDINARY',
        draftResolutionText: 'Resolved that...',
      }),
    ).toBe(true);
    expect(ok(mt.agendaReorder, { itemIds: [1, 1] })).toBe(false);
    expect(
      ok(cd.attendance, { marks: [{ attendeeId: 1, attendance: 'PRESENT', attendanceMode: 'ONLINE' }] }),
    ).toBe(true);
    expect(ok(cd.attendance, { marks: [] })).toBe(false);
    expect(
      ok(cd.attendance, {
        marks: [
          { attendeeId: 1, attendance: 'PRESENT' },
          { attendeeId: 1, attendance: 'ABSENT' },
        ],
      }),
    ).toBe(false);
    expect(ok(cd.proxyVerify, { decision: 'REJECT' })).toBe(false);
    expect(ok(cd.proxyVerify, { decision: 'REJECT', reason: 'The signature does not match' })).toBe(true);
    expect(ok(cd.meetingAdjourn, { version: 1, reason: 'Quorum was not reached', newStartAt: start })).toBe(
      true,
    );
  });
  it('8.4 resolutions, 8.5 minutes and action items', () => {
    const r = { resolutionKind: 'ORDINARY', text: 'Resolved that the painting quote is approved.' };
    expect(ok(cd.resolutionCreate, { ...r, votesFor: 3, votesAgainst: 1 })).toBe(true);
    expect(ok(cd.resolutionCreate, r)).toBe(false);
    expect(ok(cd.resolutionCreate, { ...r, voteSource: 'POLL', pollId: 4 })).toBe(true);
    expect(ok(cd.resolutionCreate, { ...r, voteSource: 'POLL', pollId: 4, votesFor: 1 })).toBe(false);
    expect(
      ok(cd.resolutionCreate, {
        ...r,
        votesFor: 3,
        votesAgainst: 1,
        proposerAttendeeId: 2,
        seconderAttendeeId: 2,
      }),
    ).toBe(false);
    expect(
      ok(cd.resolutionLink, {
        linkedEntityType: 'EXPENSE',
        linkedEntityId: 3,
        amountPaise: 10_000_000_000_001,
      }),
    ).toBe(false);
    expect(ok(cd.minutesGenerate, { replace: true })).toBe(true);
    expect(ok(cd.minutesGenerate, { overwrite: true })).toBe(false); // README D11
    expect(ok(cd.minutesSave, { version: 1, minutesText: '' })).toBe(false);
    expect(ok(cd.actionCreate, { title: 'Get quotes', ownerUserId: 3, dueDate: '2026-12-31' })).toBe(true);
    expect(ok(cd.actionCreate, { title: 'Get quotes', ownerUserId: 3, dueDate: '2026-02-30' })).toBe(false);
    expect(cd.actionList.parse({ overdue: 'true' })).toMatchObject({ overdue: true });
  });
  it('8.6 polls and ballots', () => {
    const p = {
      title: 'Repaint in 2027?',
      choiceType: 'SINGLE',
      options: [{ label: 'Yes' }, { label: 'No' }],
      audience: 'OWNERS',
      opensAt: '2026-12-08T04:30:00.000Z',
      closesAt: '2026-12-10T04:30:00.000Z',
    };
    expect(pl.pollCreate.parse(p)).toMatchObject({
      pollKind: 'INFORMAL',
      resultVisibility: 'AFTER_CLOSE',
      isAnonymous: false,
    });
    // T22-23: the 2–20 count is a business rule (422 POLL_OPTIONS_INVALID), the schema only bounds the array
    expect(ok(pl.pollCreate, { ...p, options: [{ label: 'Yes' }] })).toBe(true);
    expect(ok(pl.pollCreate, { ...p, options: [] })).toBe(false);
    expect(ok(pl.pollCreate, { ...p, meetingId: 3 })).toBe(false);
    expect(ok(pl.pollCreate, { ...p, meetingId: 3, agendaItemId: 9 })).toBe(true);
    expect(ok(pl.pollCreate, { ...p, audience: 'COMMITTEE', buildingIds: [1] })).toBe(false);
    expect(ok(pl.pollCreate, { ...p, closesAt: p.opensAt })).toBe(false);
    expect(
      ok(pl.pollCreate, { ...p, eligibilityRules: { duesCleared: true, maxDuesPaise: 10_000_001 } }),
    ).toBe(false);
    expect(pl.pollPatch.parse({ version: 1 })).toEqual({ version: 1 }); // a PATCH never injects defaults
    expect(ok(pl.ballot, { optionIds: [1] })).toBe(true);
    expect(ok(pl.ballot, { optionIds: [] })).toBe(false);
    expect(ok(pl.ballot, { optionIds: [1, 1] })).toBe(false);
    expect(ok(pl.ballot, { optionIds: [1], choice: 'x' })).toBe(false);
  });
  it('8.7 elections, nominations, officer desk and ballots', () => {
    const e = {
      title: 'Committee election 2027',
      totalSeats: 5,
      seatCategories: [{ key: 'GENERAL', label: 'General', seats: 5 }],
      returningOfficerUserId: 9,
      nominationsOpenAt: '2026-12-08T04:30:00.000Z',
      nominationsCloseAt: '2026-12-10T04:30:00.000Z',
      scrutinyEndsAt: '2026-12-11T04:30:00.000Z',
      withdrawalDeadlineAt: '2026-12-12T04:30:00.000Z',
      pollingOpensAt: '2026-12-13T04:30:00.000Z',
      pollingClosesAt: '2026-12-13T12:30:00.000Z',
    };
    expect(ok(el.electionCreate, e)).toBe(true);
    expect(ok(el.electionCreate, { ...e, totalSeats: 2 })).toBe(false);
    expect(
      ok(el.electionCreate, { ...e, seatCategories: [{ key: 'general', label: 'General', seats: 5 }] }),
    ).toBe(false);
    expect(ok(el.electionCreate, { ...e, termStartDate: '2027-01-01', termEndDate: '2026-12-31' })).toBe(
      false,
    );
    const n = { unitId: 1, seatCategoryKey: 'GENERAL', proposerUserId: 2, seconderUserId: 3 };
    expect(ok(el.myNomination, n)).toBe(true);
    expect(ok(el.myNomination, { ...n, seconderUserId: 2 })).toBe(false);
    expect(ok(el.paperNomination, { ...n, candidateUserId: 4 })).toBe(false);
    expect(ok(el.paperNomination, { ...n, candidateUserId: 4, formFileId: 7 })).toBe(true);
    expect(ok(el.rollAdd, { unitId: 3, reason: 'Ownership registered late' })).toBe(true);
    expect(ok(el.rollEdit, { action: 'ADD', reason: 'Ownership registered late' })).toBe(false); // README D23
    expect(ok(el.rollEdit, { action: 'REMOVE', reason: 'Flat sold before the roll' })).toBe(true);
    expect(ok(el.scrutinise, { decision: 'REJECT' })).toBe(false);
    expect(ok(el.tieBreak, { categoryKey: 'GENERAL', witnessName: 'Mr Rao' })).toBe(true);
    expect(ok(el.ballot, { choices: [] })).toBe(true); // a blank ballot (BR-22-64)
    expect(
      ok(el.ballot, {
        choices: [
          { seatCategoryKey: 'GENERAL', candidateIds: [1] },
          { seatCategoryKey: 'GENERAL', candidateIds: [2] },
        ],
      }),
    ).toBe(false);
  });
});
