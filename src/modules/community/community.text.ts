import { createHash } from 'node:crypto';
import { LIMITS, TEXT, type FilterFlag } from './community.constants';
import { PROFANITY_WORDS, PROHIBITED_TERMS } from './community.profanity';
import { contentBlocked, prohibitedItem } from './community.errors';

/**
 * Text rules of module 26 (BR-26-11 to BR-26-13, BR-26-20 links, BR-26-43). Pure functions; every part runs user text through `filterText`
 * (posts, comments, captions, listings, lost and found, group descriptions, contact messages) before it is stored.
 */

// ------------------------------------------------------------------ BR-26-11: clean the text that is stored
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
const ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF]/g;

/**
 * Trims, removes control characters (keeps line breaks; tabs become spaces) and zero-width characters, and collapses runs of more than
 * 3 blank lines to 3. HTML is never rendered by the apps, so it is stored as typed.
 */
export function cleanText(input: string): string {
  const blank = LIMITS.blankLinesMax;
  return input
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, ' ')
    .replace(CONTROL, '')
    .replace(ZERO_WIDTH, '')
    .split('\n')
    .map(l => l.replace(/\s+$/u, ''))
    .join('\n')
    .replace(new RegExp(`\\n{${blank + 2},}`, 'g'), '\n'.repeat(blank + 1))
    .trim();
}

// ------------------------------------------------------------------ BR-26-12 step 1: normalise for matching (never stored)
const LEET: Record<string, string> = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '@': 'a', $: 's' };
/** Leet characters that stand for more than one letter: `findTerms` tries each reading ("bu11sh1t" is "bullshit"). */
const AMBIGUOUS_LEET: Record<string, readonly string[]> = { '1': ['i', 'l'] };
/** At most this many ambiguous characters per word are tried both ways (2^8 readings); the rest keep their `LEET` letter. */
const AMBIGUOUS_MAX = 8;

/**
 * Lower case, no Latin diacritics, no zero-width characters, `0 1 3 4 5 @ $` mapped to `o i e a s a s`, letters repeated 3+ times cut
 * to 2. Marks of other scripts stay: a Devanagari vowel sign is part of the word ("साला" must not become "सल").
 */
export function normalise(input: string): string {
  return leet(base(input));
}
/** `normalise` without the leet mapping. */
function base(input: string): string {
  return input
    .toLowerCase()
    .normalize('NFKD')
    .replace(/(\p{Script=Latin})\p{M}+/gu, '$1')
    .replace(ZERO_WIDTH, '');
}
const leet = (s: string): string =>
  s.replace(/[0134@$5]/g, c => LEET[c] ?? c).replace(/(\p{L})\1{2,}/gu, '$1$1');

const words = (normalised: string): string[] => normalised.split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);

/** Every reading of one word (before the leet mapping) as normalised words: one per choice of each ambiguous character. */
function readings(raw: string): string[] {
  let out = [''];
  let n = 0;
  for (const ch of raw) {
    const alts = AMBIGUOUS_LEET[ch];
    if (alts && n < AMBIGUOUS_MAX) {
      n++;
      out = out.flatMap(p => alts.map(a => p + a));
    } else out = out.map(p => p + ch);
  }
  return [...new Set(out.map(leet))];
}
/** Every run of a repeated letter cut to one ("shiit" and "shit" both become "shit"): the second comparison of `findTerms`. */
const single = (w: string): string => w.replace(/(\p{L})\1+/gu, '$1');

/** Whole-word matches of `terms` (one or more words each) in `text`; returns the matched terms (normalised), in list order. */
export function findTerms(text: string, terms: readonly string[]): string[] {
  // each word of the text with all its readings (an ambiguous leet character gives more than one), exact and with repeats cut
  const toks = words(base(text).replace(/[034@$5]/g, c => LEET[c] ?? c)).map(readings);
  if (!toks.length || !terms.length) return [];
  const flat = toks.map(r => new Set(r.map(single)));
  const exact = toks.map(r => new Set(r));
  const hits: string[] = [];
  for (const term of terms) {
    const tw = words(normalise(term));
    if (!tw.length) continue;
    const tws = tw.map(single);
    for (let i = 0; i + tw.length <= toks.length; i++) {
      let ok = true;
      for (let j = 0; j < tw.length && ok; j++) ok = exact[i + j]!.has(tw[j]!) || flat[i + j]!.has(tws[j]!);
      if (ok) {
        hits.push(tw.join(' '));
        break;
      }
    }
  }
  return hits;
}

// ------------------------------------------------------------------ BR-26-13: masking
/** Indian mobile numbers: optional +91 / 91 / 0 prefix, first digit 6-9, spaces or hyphens between digits. */
const MOBILE = /(?<![\p{N}+])(?:(?:\+|00)?91[\s-]*|0)?[6-9](?:[\s-]*\d){9}(?!\p{N})/gu;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;

export function maskContacts(text: string): { text: string; flags: FilterFlag[] } {
  const flags: FilterFlag[] = [];
  let out = text.replace(EMAIL, () => {
    if (!flags.includes('EMAIL_MASKED')) flags.push('EMAIL_MASKED');
    return TEXT.emailHidden;
  });
  out = out.replace(MOBILE, () => {
    if (!flags.includes('PHONE_MASKED')) flags.unshift('PHONE_MASKED');
    return TEXT.phoneHidden;
  });
  return { text: out, flags };
}

// ------------------------------------------------------------------ BR-26-20: links
const LINK = /\b(?:https?:\/\/|www\.)[^\s]+/gi;
export const countLinks = (text: string): number => (text.match(LINK) ?? []).length;

// ------------------------------------------------------------------ the filter every part calls
export interface FilterOptions {
  /** `community.blockedWords` of the society (already lower case). */
  blockedWords: readonly string[];
  /** `community.maskPhoneNumbers`. */
  maskPhoneNumbers: boolean;
  /** Platform list override (tests pass placeholder words); default `PROFANITY_WORDS`. */
  platformWords?: readonly string[];
  /** Field name used in the 422 error (default `body`). */
  field?: string;
}
export interface FilterResult {
  /** Cleaned and masked text: store this. */
  text: string;
  /** Subset of PHONE_MASKED, EMAIL_MASKED, SOCIETY_WORD, in that order. */
  flags: FilterFlag[];
  /** True when a society word matched: the item is held (`statusReason = SOCIETY_WORD`, see `decideStatus`). */
  societyWordHit: boolean;
}

/**
 * BR-26-11 to 13 and the link rule of BR-26-20, in the spec order: clean, platform profanity (`422 COMMUNITY_CONTENT_BLOCKED`, nothing
 * saved), more than 3 links (`422 COMMUNITY_CONTENT_BLOCKED`), society word list (hold + flag), then masking. Matching runs on the
 * text as typed, so a masked number never hides a word. Several fields of one item: call once per field and merge with `mergeFilters`.
 */
export function filterText(input: string, o: FilterOptions): FilterResult {
  const text = cleanText(input);
  const field = o.field ?? 'body';
  if (findTerms(text, o.platformWords ?? PROFANITY_WORDS).length)
    throw contentBlocked(field, 'Please remove offensive words');
  if (countLinks(text) > LIMITS.maxLinks) throw contentBlocked(field, `Use at most ${LIMITS.maxLinks} links`);
  const societyWordHit = findTerms(text, o.blockedWords).length > 0;
  const masked = o.maskPhoneNumbers ? maskContacts(text) : { text, flags: [] as FilterFlag[] };
  const flags: FilterFlag[] = [...masked.flags];
  if (societyWordHit) flags.push('SOCIETY_WORD');
  return { text: masked.text, flags, societyWordHit };
}

/** Flags of several fields of one item (title and description of a listing), without duplicates, in FILTER_FLAGS order. */
export function mergeFilters(...results: FilterResult[]): { flags: FilterFlag[]; societyWordHit: boolean } {
  const order: FilterFlag[] = ['PHONE_MASKED', 'EMAIL_MASKED', 'SOCIETY_WORD'];
  const all = new Set(results.flatMap(r => r.flags));
  return { flags: order.filter(f => all.has(f)), societyWordHit: results.some(r => r.societyWordHit) };
}

/** BR-26-43: `422 LISTING_PROHIBITED_ITEM` when a listing title or description holds a prohibited term (after normalisation). */
export function assertNotProhibited(
  fields: Record<string, string | null | undefined>,
  terms: readonly string[] = PROHIBITED_TERMS,
): void {
  for (const [field, value] of Object.entries(fields))
    if (value && findTerms(value, terms).length) throw prohibitedItem(field);
}

/** BR-26-20: stable fingerprint of a text for the duplicate rule (normalised, whitespace collapsed). */
export const textFingerprint = (text: string): string =>
  createHash('sha256')
    .update(words(normalise(cleanText(text))).join(' '))
    .digest('hex');
