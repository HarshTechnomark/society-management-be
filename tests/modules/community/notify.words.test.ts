import { describe, expect, it } from 'vitest';
import { renderChannels } from '../../../src/modules/communication/communication.render';
import { COMMUNITY_TEMPLATES } from '../../../src/modules/community/community.notify.templates';
import { formatWhen, notifyWords } from '../../../src/modules/community/community.notify.words';

/** Renders `key` in `locale` the way module 16 does, from the raw data a sender passes (browser test MEDIUM-1, LOW-1). */
function render(key: string, raw: Record<string, unknown>, locale = 'en-IN') {
  const d = COMMUNITY_TEMPLATES.find(x => x.key === key)!;
  const texts = { ...d.text['en-IN'], ...d.text[locale as 'en-IN'] };
  const r = renderChannels(
    texts,
    d.variables,
    notifyWords(key, { link: '/community/posts', adminLink: '/community/moderation', ...raw }),
  );
  return `${r.inApp!.title} | ${r.inApp!.body}`;
}
/** The sample without the display words: what a service passes. */
const rawSample = (s: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(s).filter(([k]) => !/Text(Hi|Mr|Gu)?$/.test(k)));

describe('notification texts in plain words', () => {
  it('no template in any language shows a raw enum value, a 24-hour time or an empty placeholder', () => {
    for (const d of COMMUNITY_TEMPLATES)
      for (const locale of Object.keys(d.text)) {
        const out = render(d.key, rawSample(d.sample), locale);
        expect(out, `${d.key} ${locale}`).not.toMatch(
          /\b(POST|COMMENT|SPAM|ABUSE|APPROVED|REJECTED|ACCEPTED|CANCELLED|REPORTS|EVENT_PHOTO)\b/,
        );
        expect(out, `${d.key} ${locale}`).not.toMatch(/\d{2}:\d{2}(?! ?[ap]m)|T\d{2}:\d{2}/);
        expect(out, `${d.key} ${locale}`).not.toContain('{{');
      }
  });

  it('enum values become words', () => {
    expect(render('community.report_received', { targetType: 'POST', reasonCode: 'SPAM' })).toBe(
      'Content reported | A post was reported (spam).',
    );
    expect(render('community.content_hidden', { targetType: 'COMMENT', reason: 'REPORTS' })).toBe(
      'Your content was hidden | Your comment is hidden for review. Neighbours reported it.',
    );
    expect(
      render('community.post_pending_review', {
        kind: 'EVENT_PHOTO',
        authorName: 'Tara N.',
        unitLabel: 'A-103',
      }),
    ).toBe('Waiting for review | A new event photo by Tara N. A-103 needs approval.');
    expect(
      render('community.group_decided', { groupName: 'Book Club', decision: 'REJECTED', note: 'Duplicate' }),
    ).toBe('Group not approved | "Book Club" was not approved. Duplicate');
    expect(render('community.group_join_decided', { groupName: 'Book Club', decision: 'APPROVED' })).toBe(
      'Join request approved | Your request to join "Book Club" was approved.',
    );
    expect(
      render('community.event_proposal_decided', { title: 'Yoga', decision: 'APPROVED', note: '' }),
    ).toMatch(/^Event proposal approved \| "Yoga" was approved\./);
    expect(
      render('community.lostfound_claim_decided', { title: 'Car keys', decision: 'ACCEPTED', note: '' }),
    ).toMatch(/^"Car keys": claim accepted \| The claim was accepted\./);
    expect(
      render(
        'community.lostfound_claim_decided',
        { title: 'Car keys', decision: 'REJECTED', note: '' },
        'hi-IN',
      ),
    ).toContain('अस्वीकृत');
  });

  it('times as "5:00 pm" in society time, "1 person", no fee line for a free event', () => {
    expect(formatWhen('2026-12-15T11:30:00.000Z')).toBe('15 Dec 2026, 5:00 pm');
    expect(formatWhen('2026-12-15T18:45:00.000Z')).toBe('16 Dec 2026, 12:15 am');
    expect(
      render('community.event_published', {
        title: 'Diwali',
        startAt: '2026-12-15T11:30:00.000Z',
        venueName: 'Clubhouse',
      }),
    ).toBe('New event: Diwali | 15 Dec 2026, 5:00 pm at Clubhouse. RSVP in the app.');
    expect(render('community.rsvp_confirmed', { title: 'Diwali', headCount: 1, feePaise: 0 })).toBe(
      'You are going | Diwali: 1 person.',
    );
    expect(render('community.rsvp_confirmed', { title: 'Diwali', headCount: 2, feePaise: 50_000 })).toBe(
      'You are going | Diwali: 2 people. Fee ₹500.',
    );
    expect(render('community.rsvp_promoted', { title: 'Diwali', headCount: 1, feePaise: 0 })).toBe(
      'A seat opened up | You are now going to Diwali (1 person).',
    );
    expect(render('community.posting_banned', { endsAt: null, note: 'Repeated abuse' })).toBe(
      'Posting paused | You cannot post in the community until a moderator lifts it. Repeated abuse',
    );
    expect(render('community.posting_banned', { endsAt: '2026-12-15T11:30:00.000Z', note: 'x' })).toContain(
      'until 15 Dec 2026, 5:00 pm',
    );
  });
});
