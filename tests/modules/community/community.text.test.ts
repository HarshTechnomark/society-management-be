import { describe, expect, it } from 'vitest';
import {
  assertNotProhibited,
  cleanText,
  countLinks,
  filterText,
  findTerms,
  maskContacts,
  mergeFilters,
  normalise,
  textFingerprint,
} from '../../../src/modules/community/community.text';
import { PROFANITY_WORDS, PROHIBITED_TERMS } from '../../../src/modules/community/community.profanity';
import { assertNotDuplicate } from '../../../src/modules/community/community.ratelimit';
import { AppError } from '../../../src/utils/errors';

// Placeholder lists: tests never spell real offensive words (m26 brief).
const PLATFORM = ['badword', 'very rude'];
const opts = { blockedWords: ['plumbing scam'], maskPhoneNumbers: true, platformWords: PLATFORM };
const err = (fn: () => unknown): AppError => {
  try {
    fn();
  } catch (e) {
    return e as AppError;
  }
  throw new Error('expected an error');
};

describe('BR-26-11 cleanText', () => {
  it('trims, strips control and zero-width characters, tabs to spaces, keeps at most 3 blank lines', () => {
    expect(cleanText('  hi\u0007 there​ \t \r\n')).toBe('hi there');
    expect(cleanText('a\tb')).toBe('a b');
    expect(cleanText('a\n\n\n\n\n\n\nb')).toBe('a\n\n\n\nb');
    expect(cleanText('a\n\n\nb')).toBe('a\n\n\nb');
    expect(cleanText('<b>bold</b>')).toBe('<b>bold</b>');
  });
});

describe('BR-26-12 normalise and findTerms', () => {
  it('lower case, diacritics, leet digits and symbols, repeated letters', () => {
    expect(normalise('BÀDW0RD')).toBe('badword');
    expect(normalise('b@dw0rd')).toBe('badword');
    expect(normalise('baaaadword')).toBe('baadword');
  });
  it('matches whole words and phrases, with stretched letters, never inside other words', () => {
    expect(findTerms('this is a B4DW0RD!', PLATFORM)).toEqual(['badword']);
    expect(findTerms('baaaadwooord here', PLATFORM)).toEqual(['badword']);
    expect(findTerms('b​adword', PLATFORM)).toEqual(['badword']);
    expect(findTerms('notabadwordatall', PLATFORM)).toEqual([]);
    expect(findTerms('he was VERY   rude', PLATFORM)).toEqual(['very rude']);
    expect(findTerms('very polite and rude', PLATFORM)).toEqual([]);
  });
  it('"1" is read as "i" and as "l", also both ways in one word (browser test LOW-4)', () => {
    const list = ['bullfrog', 'pillbox', 'mild'];
    expect(findTerms('a bu11fr0g', list)).toEqual(['bullfrog']);
    expect(findTerms('p1llb0x', list)).toEqual(['pillbox']); // one "1" is an i, the other letters are l
    expect(findTerms('m1ld or mi1d', list)).toEqual(['mild']);
    expect(findTerms('1111 and b1', list)).toEqual([]);
  });
  it('Devanagari words keep their vowel signs: whole words match, a word with other vowels does not', () => {
    const list = ['पानी', 'बहुत खराब'];
    expect(findTerms('यह पानी है', list)).toEqual(['पानी']);
    expect(findTerms('पनी पानीपत', list)).toEqual([]);
    expect(findTerms('बहुत  खराब!', list)).toEqual(['बहुत खराब']);
    expect(findTerms('saala', ['saala'])).toEqual(['saala']);
  });
  it('the platform list has Latin and Devanagari Hindi and Marathi entries', () => {
    expect(PROFANITY_WORDS.some(w => /\p{Script=Devanagari}/u.test(w))).toBe(true);
    expect(PROFANITY_WORDS).toContain('kamina');
  });
  it('platform lists are non-empty, normalised and without duplicates', () => {
    for (const list of [PROFANITY_WORDS, PROHIBITED_TERMS]) {
      expect(list.length).toBeGreaterThan(20);
      expect(new Set(list).size).toBe(list.length);
      for (const w of list) expect(normalise(w)).toBe(w);
    }
  });
});

describe('BR-26-13 maskContacts', () => {
  it.each([
    ['call 9876543210 now', 'call [number hidden] now'],
    ['+91 98765 43210', '[number hidden]'],
    ['+91-98765-43210', '[number hidden]'],
    ['0091 9876543210', '[number hidden]'],
    ['09876543210', '[number hidden]'],
    ['98 76 54 32 10', '[number hidden]'],
  ])('masks %s', (input, out) => {
    expect(maskContacts(input)).toEqual({ text: out, flags: ['PHONE_MASKED'] });
  });
  it.each(['flat 1203 on floor 12', 'pay Rs 5000', 'order 1234567890', 'pin 400076', 'year 2026'])(
    'leaves %s alone',
    input => expect(maskContacts(input)).toEqual({ text: input, flags: [] }),
  );
  it('masks e-mail addresses too, flags in a fixed order', () => {
    expect(maskContacts('mail a.b@x.co.in or 9876543210')).toEqual({
      text: 'mail [email hidden] or [number hidden]',
      flags: ['PHONE_MASKED', 'EMAIL_MASKED'],
    });
  });
});

describe('filterText (BR-26-11..13, BR-26-20 links)', () => {
  it('platform word: 422 COMMUNITY_CONTENT_BLOCKED on the field', () => {
    const e = err(() => filterText('a b4dword here', { ...opts, field: 'title' }));
    expect(e.status).toBe(422);
    expect(e.code).toBe('COMMUNITY_CONTENT_BLOCKED');
    expect(e.errors?.[0]?.field).toBe('title');
  });
  it('more than 3 links: 422; 3 links pass', () => {
    const three = 'https://a.in www.b.in http://c.in';
    expect(countLinks(three)).toBe(3);
    expect(filterText(three, opts).flags).toEqual([]);
    expect(err(() => filterText(`${three} https://d.in`, opts)).code).toBe('COMMUNITY_CONTENT_BLOCKED');
  });
  it('society word: kept, flagged SOCIETY_WORD, societyWordHit true', () => {
    const r = filterText('Beware of the Plumbing  SCAM, call 9876543210', opts);
    expect(r).toEqual({
      text: 'Beware of the Plumbing  SCAM, call [number hidden]',
      flags: ['PHONE_MASKED', 'SOCIETY_WORD'],
      societyWordHit: true,
    });
  });
  it('maskPhoneNumbers off keeps the number', () => {
    expect(filterText('call 9876543210', { ...opts, maskPhoneNumbers: false })).toEqual({
      text: 'call 9876543210',
      flags: [],
      societyWordHit: false,
    });
  });
  it('the default platform list is used when none is passed (a clean text passes)', () => {
    expect(
      filterText('Lovely Diwali evening, thank you all!', { blockedWords: [], maskPhoneNumbers: true }).text,
    ).toBe('Lovely Diwali evening, thank you all!');
  });
  it('mergeFilters unions flags in order', () => {
    const a = filterText('mail a@b.in', opts);
    const b = filterText('9876543210 plumbing scam', opts);
    expect(mergeFilters(a, b)).toEqual({
      flags: ['PHONE_MASKED', 'EMAIL_MASKED', 'SOCIETY_WORD'],
      societyWordHit: true,
    });
  });
});

describe('BR-26-43 prohibited items, BR-26-20 duplicates', () => {
  it('prohibited term in a field: 422 LISTING_PROHIBITED_ITEM on that field', () => {
    const e = err(() => assertNotProhibited({ title: 'Old sofa', description: 'and some L1QU0R bottles' }));
    expect(e.status).toBe(422);
    expect(e.code).toBe('LISTING_PROHIBITED_ITEM');
    expect(e.errors?.[0]?.field).toBe('description');
    expect(() => assertNotProhibited({ title: 'Wine glasses, set of 6', description: null })).not.toThrow();
  });
  it('same text after normalisation is a duplicate (409 DUPLICATE); empty texts never are', () => {
    expect(textFingerprint('Hello   World!')).toBe(textFingerprint('hello world'));
    expect(err(() => assertNotDuplicate('HELLO world', ['other', 'hello, world'])).code).toBe('DUPLICATE');
    expect(() => assertNotDuplicate('hello there', ['hello world'])).not.toThrow();
    expect(() => assertNotDuplicate('  ', ['', ' '])).not.toThrow();
  });
});
