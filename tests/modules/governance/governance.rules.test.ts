import { describe, expect, it } from 'vitest';
import {
  agendaAmendmentAllowed,
  ballotProblems,
  canonicalJson,
  castingVoteAllowed,
  checkNoticePeriod,
  clearDaysBetween,
  drawOfLots,
  earliestMeetingDate,
  labelKeyOf,
  minutesHashOf,
  noticeDaysFor,
  participationMet,
  pollOptionProblems,
  pollOutcome,
  pollSettingProblems,
  pollWindowValid,
  qrTokenFor,
  qrTokenValid,
  qrValidUntil,
  qrWindowOf,
  quorumRequired,
  rankCategory,
  resolutionOutcome,
  resultHashOf,
  resultsVisible,
  rollHashOf,
  roundCastAt,
  seatProblems,
  stripHtml,
  timelineProblems,
  votesWithinPresent,
} from '../../../src/modules/governance/governance.rules';

const days = {
  noticeDaysAgm: 14,
  noticeDaysSgm: 14,
  noticeDaysCommittee: 3,
  noticeDaysSubCommittee: 1,
  noticeDaysAdjourned: 7,
};

describe('notice period (BR-22-2, BR-22-3, BR-22-7)', () => {
  it('clear days exclude both ends; earliest date = publish + N + 1', () => {
    expect(clearDaysBetween('2026-10-30', '2026-11-14')).toBe(14);
    expect(earliestMeetingDate('2026-10-30', 14)).toBe('2026-11-14');
    expect(noticeDaysFor('AGM', false, days)).toBe(14);
    expect(noticeDaysFor('AGM', true, days)).toBe(7);
    expect(noticeDaysFor('COMMITTEE', true, days)).toBe(3);
    expect(noticeDaysFor('SUB_COMMITTEE', false, days)).toBe(1);
  });
  it('too short: committee short notice with the setting and a reason; otherwise the section 12 codes', () => {
    const base = {
      publishYmd: '2026-12-07',
      meetingYmd: '2026-12-09',
      requiredDays: 3,
      shortNoticeCommittee: true,
    };
    expect(checkNoticePeriod({ ...base, type: 'COMMITTEE', meetingYmd: '2026-12-11' })).toEqual({
      ok: true,
      shortNotice: false,
    });
    expect(
      checkNoticePeriod({ ...base, type: 'COMMITTEE', shortNoticeReason: 'Urgent lift repair' }),
    ).toEqual({ ok: true, shortNotice: true });
    expect(checkNoticePeriod({ ...base, type: 'COMMITTEE' })).toEqual({
      ok: false,
      code: 'NOTICE_PERIOD_TOO_SHORT',
      earliestDate: '2026-12-11',
    });
    expect(
      checkNoticePeriod({ ...base, type: 'AGM', requiredDays: 14, shortNoticeReason: 'Urgent' }),
    ).toMatchObject({
      ok: false,
      code: 'SHORT_NOTICE_NOT_ALLOWED',
    });
    expect(
      checkNoticePeriod({
        ...base,
        type: 'COMMITTEE',
        shortNoticeCommittee: false,
        shortNoticeReason: 'Urgent',
      }),
    ).toMatchObject({
      code: 'SHORT_NOTICE_NOT_ALLOWED',
    });
  });
  it('AGM agenda changes need the full notice still ahead; committee agendas are free', () => {
    expect(agendaAmendmentAllowed('AGM', '2026-12-01', '2026-12-16', 14)).toBe(true);
    expect(agendaAmendmentAllowed('AGM', '2026-12-02', '2026-12-16', 14)).toBe(false);
    expect(agendaAmendmentAllowed('COMMITTEE', '2026-12-15', '2026-12-16', 3)).toBe(true);
  });
});

describe('quorum and resolutions (BR-22-17, BR-22-22, BR-22-27, BR-22-28)', () => {
  it('quorum rules, capped at the base, at least 1, NONE on an adjourned continuation', () => {
    expect(quorumRequired(72, { rule: 'LOWER_OF', fractionBp: 3333, fixed: 20 })).toBe(20);
    expect(quorumRequired(30, { rule: 'LOWER_OF', fractionBp: 3333, fixed: 20 })).toBe(10);
    expect(quorumRequired(72, { rule: 'HIGHER_OF', fractionBp: 3333, fixed: 20 })).toBe(24);
    expect(quorumRequired(7, { rule: 'MAJORITY' })).toBe(4);
    expect(quorumRequired(8, { rule: 'MAJORITY' })).toBe(5);
    expect(quorumRequired(5, { rule: 'FIXED', fixed: 20 })).toBe(5);
    expect(quorumRequired(0, { rule: 'MAJORITY' })).toBe(1);
    expect(quorumRequired(72, { rule: 'MAJORITY' }, { adjournedNone: true })).toBe(0);
  });
  it('ordinary needs for > against; special two thirds / three quarters; abstentions never count; casting vote', () => {
    const o = (
      votesFor: number,
      votesAgainst: number,
      kind: 'ORDINARY' | 'SPECIAL' = 'ORDINARY',
      sm: 'TWO_THIRDS' | 'THREE_QUARTERS' = 'TWO_THIRDS',
      castingVote: 'FOR' | null = null,
    ) => resolutionOutcome({ kind, votesFor, votesAgainst, specialMajority: sm, castingVote });
    expect(o(5, 4)).toBe('PASSED');
    expect(o(4, 4)).toBe('FAILED');
    expect(o(4, 4, 'ORDINARY', 'TWO_THIRDS', 'FOR')).toBe('PASSED');
    expect(o(0, 0)).toBe('FAILED');
    expect(o(20, 10, 'SPECIAL')).toBe('PASSED');
    expect(o(19, 10, 'SPECIAL')).toBe('FAILED');
    expect(o(30, 10, 'SPECIAL', 'THREE_QUARTERS')).toBe('PASSED');
    expect(o(29, 10, 'SPECIAL', 'THREE_QUARTERS')).toBe('FAILED');
    expect(
      castingVoteAllowed({
        chairCastingVote: true,
        meetingType: 'COMMITTEE',
        kind: 'ORDINARY',
        votesFor: 3,
        votesAgainst: 3,
      }),
    ).toBe(true);
    expect(
      castingVoteAllowed({
        chairCastingVote: true,
        meetingType: 'AGM',
        kind: 'ORDINARY',
        votesFor: 3,
        votesAgainst: 3,
      }),
    ).toBe(false);
    expect(
      castingVoteAllowed({
        chairCastingVote: true,
        meetingType: 'COMMITTEE',
        kind: 'SPECIAL',
        votesFor: 3,
        votesAgainst: 3,
      }),
    ).toBe(false);
    expect(votesWithinPresent({ for: 3, against: 2, abstain: 1 }, 6)).toBe(true);
    expect(votesWithinPresent({ for: 3, against: 2, abstain: 2 }, 6)).toBe(false);
  });
});

describe('polls (BR-22-41..49)', () => {
  const opts = (...labels: string[]) => labels.map(label => ({ label }));
  it('options and choices', () => {
    expect(
      pollOptionProblems({
        choiceType: 'SINGLE',
        minChoices: 1,
        maxChoices: 1,
        passRule: 'NONE',
        options: opts('Yes', 'No'),
      }),
    ).toEqual([]);
    expect(
      pollOptionProblems({
        choiceType: 'SINGLE',
        minChoices: 1,
        maxChoices: 1,
        passRule: 'NONE',
        options: opts('Yes', ' yes '),
      }),
    ).toHaveLength(1);
    expect(
      pollOptionProblems({
        choiceType: 'SINGLE',
        minChoices: 1,
        maxChoices: 1,
        passRule: 'NONE',
        options: opts('Only'),
      }),
    ).toHaveLength(1);
    expect(
      pollOptionProblems({
        choiceType: 'MULTIPLE',
        minChoices: 1,
        maxChoices: 1,
        passRule: 'NONE',
        options: opts('A', 'B', 'C'),
      }),
    ).toHaveLength(1);
    expect(
      pollOptionProblems({
        choiceType: 'MULTIPLE',
        minChoices: 1,
        maxChoices: 3,
        passRule: 'NONE',
        options: opts('A', 'B', 'C'),
      }),
    ).toEqual([]);
    expect(
      pollOptionProblems({
        choiceType: 'SINGLE',
        minChoices: 1,
        maxChoices: 1,
        passRule: 'SIMPLE_MAJORITY',
        options: [
          { label: 'Yes', isPassOption: true },
          { label: 'No' },
          { label: 'Abstain', isAbstain: true },
        ],
      }),
    ).toEqual([]);
    expect(
      pollOptionProblems({
        choiceType: 'SINGLE',
        minChoices: 1,
        maxChoices: 1,
        passRule: 'SIMPLE_MAJORITY',
        options: [{ label: 'Yes' }, { label: 'No' }],
      }),
    ).toContain('A pass rule needs exactly one pass option');
    expect(
      pollOptionProblems({
        choiceType: 'SINGLE',
        minChoices: 1,
        maxChoices: 1,
        passRule: 'SIMPLE_MAJORITY',
        options: [{ label: 'Yes', isPassOption: true, isAbstain: true }, { label: 'No' }],
      }),
    ).toContain('The abstain option cannot be the pass option');
    expect(labelKeyOf('  Repaint IN 2027 ')).toBe('repaint in 2027');
  });
  it('settings, window, participation, outcome and visibility', () => {
    const base = {
      pollKind: 'INFORMAL' as const,
      isAnonymous: false,
      allowVoteChange: false,
      resultVisibility: 'AFTER_CLOSE' as const,
      audience: 'OWNERS' as const,
      voteBasis: 'UNIT' as const,
      tenantsMayVote: false,
    };
    expect(pollSettingProblems(base)).toEqual([]);
    expect(pollSettingProblems({ ...base, isAnonymous: true, allowVoteChange: true })).toHaveLength(1);
    expect(pollSettingProblems({ ...base, pollKind: 'FORMAL', resultVisibility: 'LIVE' })).toHaveLength(1);
    expect(pollSettingProblems({ ...base, audience: 'RESIDENTS' })).toHaveLength(1);
    expect(pollSettingProblems({ ...base, audience: 'RESIDENTS', tenantsMayVote: true })).toEqual([]);
    expect(pollSettingProblems({ ...base, audience: 'COMMITTEE' })).toHaveLength(1);
    const now = new Date('2026-12-07T04:30:00Z');
    expect(pollWindowValid(now, new Date(now.getTime() + 3_600_000), now)).toBe(true);
    expect(pollWindowValid(now, new Date(now.getTime() + 3_599_000), now)).toBe(false);
    expect(pollWindowValid(now, new Date(now.getTime() + 61 * 86_400_000), now)).toBe(false);
    expect(
      pollWindowValid(new Date(now.getTime() - 3_600_000), new Date(now.getTime() + 7_200_000), now),
    ).toBe(false);
    expect(participationMet(5, 10, 5000)).toBe(true);
    expect(participationMet(4, 10, 5000)).toBe(false);
    expect(participationMet(0, 10, null)).toBe(true);
    expect(pollOutcome('NONE', 3, 5)).toBe('NO_RULE');
    expect(pollOutcome('SIMPLE_MAJORITY', 3, 5)).toBe('PASSED');
    expect(pollOutcome('SIMPLE_MAJORITY', 2, 4)).toBe('FAILED');
    expect(pollOutcome('TWO_THIRDS', 2, 3)).toBe('PASSED');
    expect(pollOutcome('THREE_QUARTERS', 2, 3)).toBe('FAILED');
    expect(pollOutcome('SIMPLE_MAJORITY', 0, 0)).toBe('FAILED');
    const v = {
      status: 'OPEN',
      resultVisibility: 'LIVE' as const,
      resultsPublished: false,
      isAnonymous: true,
      ballotsCast: 4,
      anonymousMinBallots: 5,
      viewer: 'VOTER' as const,
    };
    expect(resultsVisible(v)).toBe(false);
    expect(resultsVisible({ ...v, ballotsCast: 5 })).toBe(true);
    expect(resultsVisible({ ...v, resultVisibility: 'AFTER_CLOSE', viewer: 'ADMIN' })).toBe(false); // no peeking, even for admins
    expect(resultsVisible({ ...v, status: 'CLOSED', resultVisibility: 'ADMIN_ONLY' })).toBe(false);
    expect(resultsVisible({ ...v, status: 'CLOSED', resultVisibility: 'ADMIN_ONLY', viewer: 'ADMIN' })).toBe(
      true,
    );
    expect(
      resultsVisible({ ...v, status: 'CLOSED', resultVisibility: 'ADMIN_ONLY', resultsPublished: true }),
    ).toBe(true);
    expect(resultsVisible({ ...v, status: 'CLOSED_INVALID' })).toBe(false);
  });
});

describe('elections (BR-22-56..66)', () => {
  const h = (n: number) => new Date(Date.parse('2026-12-08T00:00:00Z') + n * 3_600_000);
  const t = {
    nominationsOpenAt: h(0),
    nominationsCloseAt: h(24),
    scrutinyEndsAt: h(48),
    withdrawalDeadlineAt: h(72),
    pollingOpensAt: h(96),
    pollingClosesAt: h(102),
  };
  it('timeline and seats', () => {
    expect(timelineProblems(t, 24)).toEqual([]);
    expect(timelineProblems({ ...t, pollingClosesAt: h(101) }, 24)).toEqual(['pollingClosesAt']);
    expect(timelineProblems({ ...t, scrutinyEndsAt: h(30) }, 24)).toEqual(['scrutinyEndsAt']);
    expect(timelineProblems(t, 24, h(-10))).toEqual(['nominationsOpenAt']);
    const range = { minStrength: 3, maxStrength: 25 };
    expect(
      seatProblems(
        5,
        [
          { key: 'GENERAL', seats: 4 },
          { key: 'WOMEN', seats: 1 },
        ],
        range,
      ),
    ).toEqual([]);
    expect(seatProblems(5, [{ key: 'WOMEN', seats: 5 }], range)).toContain('The first category is GENERAL');
    expect(seatProblems(5, [{ key: 'GENERAL', seats: 4 }], range)).toContain(
      'Category seats must add up to totalSeats',
    );
    expect(seatProblems(2, [{ key: 'GENERAL', seats: 2 }], range)).toHaveLength(1);
  });
  it('ranking, ties straddling the last seat, unopposed, draw of lots, ballots', () => {
    const c = (id: number, voteCount: number) => ({ id, name: `C${id}`, voteCount });
    expect(rankCategory([c(1, 9), c(2, 7), c(3, 5)], 2)).toMatchObject({
      elected: [1, 2],
      tied: [],
      drawSeats: 0,
    });
    expect(rankCategory([c(1, 9), c(2, 5), c(3, 5)], 2)).toMatchObject({
      elected: [1],
      tied: [2, 3],
      drawSeats: 1,
    });
    expect(rankCategory([c(1, 5), c(2, 5)], 2)).toMatchObject({ elected: [1, 2], tied: [] });
    expect(rankCategory([c(1, 0)], 3)).toMatchObject({ elected: [1] });
    expect(rankCategory([c(1, 9), c(2, 5), c(3, 5)], 2).ranked.map(r => r.rank)).toEqual([1, 2, 2]);
    const fixed = drawOfLots([2, 3, 4], 1, () => 0);
    expect(fixed.order).toEqual([3, 4, 2]);
    expect(fixed.elected).toEqual([3]);
    const real = drawOfLots([2, 3, 4], 2);
    expect(real.order.sort()).toEqual([2, 3, 4]);
    const contested = new Map([['GENERAL', { seats: 2, candidateIds: new Set([1, 2, 3]) }]]);
    expect(ballotProblems([{ seatCategoryKey: 'GENERAL', candidateIds: [1, 2] }], contested)).toEqual([]);
    expect(ballotProblems([], contested)).toEqual([]); // blank ballot
    expect(ballotProblems([{ seatCategoryKey: 'GENERAL', candidateIds: [1, 2, 3] }], contested)).toHaveLength(
      1,
    );
    expect(ballotProblems([{ seatCategoryKey: 'GENERAL', candidateIds: [1, 1] }], contested)).toHaveLength(1);
    expect(ballotProblems([{ seatCategoryKey: 'WOMEN', candidateIds: [] }], contested)).toHaveLength(1);
    expect(ballotProblems([{ seatCategoryKey: 'GENERAL', candidateIds: [9] }], contested)).toEqual([
      'Unknown candidate',
    ]);
  });
});

describe('hashes, secrecy and QR (BR-22-14, BR-22-35, BR-22-75, BR-22-83)', () => {
  it('canonical JSON sorts keys; hashes are stable and order-free for the roll', () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe('{"a":[2,{"c":2,"d":1}],"b":1}');
    expect(rollHashOf(['U2', 'U1'])).toBe(rollHashOf(['U1', 'U2']));
    expect(rollHashOf(['U1'])).toMatch(/^[0-9a-f]{64}$/);
    expect(resultHashOf({ a: 1 }, 'x')).not.toBe(resultHashOf({ a: 2 }, 'x'));
    const mh = minutesHashOf({
      meetingNo: 'MTG/1',
      minutesText: 'Text',
      resolutions: [],
      present: [],
    } as never);
    expect(mh).toMatch(/^[0-9a-f]{64}$/);
  });
  it('cast time: secret ballots to a 15-minute bucket, named polls to the minute (README D15)', () => {
    const at = new Date('2026-12-07T04:37:42.123Z');
    expect(roundCastAt(at, true).toISOString()).toBe('2026-12-07T04:30:00.000Z');
    expect(roundCastAt(at, false).toISOString()).toBe('2026-12-07T04:37:00.000Z');
  });
  it('QR tokens rotate per window; the previous window is accepted; never another meeting', () => {
    const at = new Date('2026-12-07T04:30:30Z');
    const w = qrWindowOf(at, 60);
    const tok = qrTokenFor(7, w);
    expect(qrTokenValid(tok, 7, at, 60)).toBe(true);
    expect(qrTokenValid(tok, 7, new Date(at.getTime() + 60_000), 60)).toBe(true);
    expect(qrTokenValid(tok, 7, new Date(at.getTime() + 120_000), 60)).toBe(false);
    expect(qrTokenValid(tok, 8, at, 60)).toBe(false);
    expect(qrTokenValid('garbage', 7, at, 60)).toBe(false);
    expect(qrValidUntil(at, 60).getTime()).toBeGreaterThan(at.getTime());
  });
  it('minutes text loses HTML tags', () => {
    expect(stripHtml('<p>Hello <b>world</b></p><script>x</script>')).toBe('Hello worldx');
  });
});
