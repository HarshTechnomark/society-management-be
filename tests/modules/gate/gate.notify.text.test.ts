import { describe, expect, it } from 'vitest';
import { renderText, smsWithinLimit } from '../../../src/modules/communication/communication.render';
import {
  INCIDENT_CATEGORY_LABEL,
  NOTIFY,
  SOS_CATEGORIES,
  SOS_CATEGORY_LABEL,
  SOS_STATUS_LABEL,
} from '../../../src/modules/gate/gate.constants';
import { GATE_TEMPLATES } from '../../../src/modules/gate/gate.notify.templates';
import { istDateTimeText, localToUtc, passValidText } from '../../../src/modules/gate/gate.rules';

/** Texts that reach a person: society time (IST) in a short form, human labels instead of codes (browser fixes of module 17). */
const tpl = (key: string) => GATE_TEMPLATES.find(t => t.key === key)!;
const en = (key: string) => tpl(key).text['en-IN']!;

describe('pass validity text in society time', () => {
  it('one day: 18:00 to 23:00 IST reads "24 Nov 6:00 pm to 11:00 pm" (not UTC)', () => {
    const v = passValidText({
      validFrom: localToUtc('2026-11-24', '18:00'),
      validUntil: localToUtc('2026-11-24', '23:00'),
    });
    expect(v).toBe('24 Nov 6:00 pm to 11:00 pm');
  });
  it('overnight, midnight and noon', () => {
    expect(
      passValidText({
        validFrom: localToUtc('2026-11-24', '22:30'),
        validUntil: localToUtc('2026-11-25', '02:00'),
      }),
    ).toBe('24 Nov 10:30 pm to 25 Nov 2:00 am');
    expect(istDateTimeText(localToUtc('2026-01-05', '00:05'))).toBe('5 Jan 12:05 am');
    expect(istDateTimeText(localToUtc('2026-01-05', '12:00'))).toBe('5 Jan 12:00 pm');
  });
  it('recurring pass: date range and daily window', () => {
    expect(
      passValidText({
        startDate: '2026-11-24',
        endDate: '2026-11-30',
        windowStart: '09:00',
        windowEnd: '18:30:00',
      }),
    ).toBe('24 Nov to 30 Nov, 9:00 am to 6:30 pm');
  });
  it('gate.pass_shared SMS keeps the whole window and stays within the segment limit', () => {
    const t = tpl(NOTIFY.passShared);
    const validText = passValidText({
      validFrom: localToUtc('2026-11-24', '22:30'),
      validUntil: localToUtc('2026-11-25', '11:45'),
    });
    const sms = renderText(
      en(NOTIFY.passShared).smsBody!,
      t.variables,
      {
        passId: 1,
        visitorName: 'Asha Patil',
        hostName: 'Riya Shah Venkataraman Iyer Ra', // 30: the longest value module 16 sends uncut (a cut adds a UCS-2 ellipsis)
        societyName: 'Green Park Co-operative Housin',
        code: '482915',
        shareUrl: `https://my.societyapp.in/p/${'x'.repeat(80)}`,
        validText,
      },
      { sms: true },
    );
    expect(sms).toContain('(24 Nov 10:30 pm to 25 Nov 11:45 am)');
    expect(sms).not.toMatch(/UTC|…\)/);
    expect(smsWithinLimit(sms)).toBe(true);
    const recurring = renderText(
      en(NOTIFY.passShared).smsBody!,
      t.variables,
      {
        passId: 1,
        code: '1',
        validText: passValidText({
          startDate: '2026-11-24',
          endDate: '2026-12-30',
          windowStart: '10:00',
          windowEnd: '23:00',
        }),
      },
      { sms: true },
    );
    expect(recurring).toContain('(24 Nov to 30 Dec, 10:00 am to 11:00 pm)');
  });
  it('no gate template prints a raw datetime variable; dates are typed so module 16 formats them', () => {
    for (const t of GATE_TEMPLATES) {
      const texts = Object.values(t.text['en-IN']!).filter((x): x is string => typeof x === 'string');
      for (const [name, spec] of Object.entries(t.variables))
        if (spec.type === 'datetime')
          expect(
            texts.some(x => x.includes(`{{${name}}}`)),
            `${t.key}.${name}`,
          ).toBe(false);
    }
    const sync = tpl(NOTIFY.syncConflicts);
    expect(
      renderText(en(NOTIFY.syncConflicts).emailSubject!, sync.variables, { count: 2, date: '2026-10-30' }),
    ).toBe('2 offline gate sync conflicts on 30 Oct 2026');
  });
});

describe('human labels instead of codes', () => {
  it('every SOS category and outcome has a label; SECURITY reads "Security threat"', () => {
    for (const c of SOS_CATEGORIES) expect(SOS_CATEGORY_LABEL[c]).toMatch(/^[A-Z][a-z]/);
    expect(SOS_CATEGORY_LABEL.SECURITY).toBe('Security threat');
    expect(SOS_STATUS_LABEL.FALSE_ALARM).toBe('False alarm');
    expect(INCIDENT_CATEGORY_LABEL.SUSPICIOUS_ACTIVITY).toBe('Suspicious activity');
  });
  it('SOS SMS reads "SOS Medical at A-101"', () => {
    const t = tpl(NOTIFY.sosRaised);
    const sms = renderText(
      en(NOTIFY.sosRaised).smsBody!,
      t.variables,
      { sosId: 1, category: SOS_CATEGORY_LABEL.MEDICAL, place: 'A-101', raisedByName: 'Riya Shah' },
      { sms: true },
    );
    expect(sms).toMatch(/^SOS Medical at A-101 raised by Riya Shah/);
  });
});
