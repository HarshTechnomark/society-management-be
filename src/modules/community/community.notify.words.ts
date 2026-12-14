import { formatMoney } from '../communication/communication.public';

/**
 * Plain words for the notification texts (browser test MEDIUM-1, LOW-1). Senders pass enum values (`POST`, `SPAM`, `APPROVED`), ISO times and
 * paise; `notifyWords()` adds display variables, one per locale (`<name>`, `<name>Hi`, `<name>Mr`, `<name>Gu`, the module 19 `statusLabelHi`
 * pattern), so no text shows a raw enum, a 24-hour time, "1 people" or "Fee ₹0". The recorded call (`communityNotifyCalls`) keeps the raw data.
 */
type Words = { en: string; hi: string; mr: string; gu: string };
export const LOCALE_SUFFIX = { en: '', hi: 'Hi', mr: 'Mr', gu: 'Gu' } as const;
type Loc = keyof typeof LOCALE_SUFFIX;
const LOCS = Object.keys(LOCALE_SUFFIX) as Loc[];

const w = (en: string, hi: string, mr: string, gu: string): Words => ({ en, hi, mr, gu });

/** What was acted on (`targetType`, `kind`). */
const TARGET: Record<string, Words> = {
  POST: w('post', 'पोस्ट', 'पोस्ट', 'પોસ્ટ'),
  COMMENT: w('comment', 'टिप्पणी', 'प्रतिक्रिया', 'ટિપ્પણી'),
  LISTING: w('listing', 'लिस्टिंग', 'जाहिरात', 'લિસ્ટિંગ'),
  LOST_FOUND: w('lost and found item', 'खोया-पाया सामान', 'हरवलेली-सापडलेली वस्तू', 'ખોવાયેલી-મળેલી વસ્તુ'),
  EVENT_PHOTO: w('event photo', 'कार्यक्रम फ़ोटो', 'कार्यक्रमाचा फोटो', 'કાર્યક્રમ ફોટો'),
  EVENT: w('event', 'कार्यक्रम', 'कार्यक्रम', 'કાર્યક્રમ'),
  GROUP: w('group', 'समूह', 'गट', 'જૂથ'),
  USER: w('profile', 'प्रोफ़ाइल', 'प्रोफाइल', 'પ્રોફાઇલ'),
};
/** Report and sanction reasons (`reasonCode`). */
const REASON: Record<string, Words> = {
  SPAM: w('spam', 'स्पैम', 'स्पॅम', 'સ્પામ'),
  ABUSE: w('abuse', 'अपशब्द', 'शिवीगाळ', 'અપશબ્દ'),
  HARASSMENT: w('harassment', 'उत्पीड़न', 'छळ', 'હેરાનગતિ'),
  SCAM: w('scam', 'धोखाधड़ी', 'फसवणूक', 'છેતરપિંડી'),
  UNSAFE: w('unsafe', 'असुरक्षित', 'असुरक्षित', 'અસુરક્ષિત'),
  PRIVACY: w('privacy', 'निजता', 'गोपनीयता', 'ગોપનીયતા'),
  PROHIBITED_ITEM: w('item not allowed', 'प्रतिबंधित वस्तु', 'प्रतिबंधित वस्तू', 'પ્રતિબંધિત વસ્તુ'),
  MISLEADING: w('misleading', 'भ्रामक', 'दिशाभूल करणारे', 'ભ્રામક'),
  OTHER: w('other', 'अन्य', 'इतर', 'અન્ય'),
  REPEAT_VIOLATION: w(
    'repeated breaks of the rules',
    'बार-बार नियम तोड़ना',
    'वारंवार नियमभंग',
    'વારંવાર નિયમભંગ',
  ),
};
/** Decisions (`decision`). */
const DECISION: Record<string, Words> = {
  APPROVED: w('approved', 'स्वीकृत', 'मंजूर', 'મંજૂર'),
  REJECTED: w('not approved', 'अस्वीकृत', 'नामंजूर', 'નામંજૂર'),
  ACCEPTED: w('accepted', 'स्वीकार', 'स्वीकारला', 'સ્વીકાર્યો'),
  WITHDRAWN: w('withdrawn', 'वापस लिया', 'मागे घेतला', 'પાછો ખેંચાયો'),
};
/** Venue booking states (`bookingStatus`). */
const BOOKING: Record<string, Words> = {
  CANCELLED: w('cancelled', 'रद्द', 'रद्द', 'રદ'),
  REJECTED: w('rejected', 'अस्वीकृत', 'नामंजूर', 'નામંજૂર'),
  EXPIRED: w('expired', 'समाप्त', 'कालबाह्य', 'સમાપ્ત'),
  MISSING: w('missing', 'नहीं मिली', 'सापडत नाही', 'મળતું નથી'),
};
/** Why content was hidden (`reason` of `content_hidden`). */
const HIDDEN_REASON: Record<string, Words> = {
  REPORTS: w(
    'Neighbours reported it.',
    'पड़ोसियों ने इसकी शिकायत की।',
    'शेजाऱ्यांनी याची तक्रार केली.',
    'પડોશીઓએ તેની ફરિયાદ કરી.',
  ),
  MODERATOR: w(
    'A moderator hid it.',
    'मॉडरेटर ने इसे छिपाया।',
    'मॉडरेटरने हे लपवले.',
    'મોડરેટરે તેને છુપાવ્યું.',
  ),
};

/** Unknown value: lower case words in English, the same text elsewhere (never a raw `SOME_ENUM`). */
const plain = (v: string): Words => {
  const s = v.toLowerCase().replace(/_/g, ' ');
  return w(s, s, s, s);
};
const lookup = (dict: Record<string, Words>, v: unknown): Words | null =>
  typeof v === 'string' && v ? (dict[v] ?? plain(v)) : null;

/** Months in English: the app's date style `15 Dec 2026` in every language (like module 16 `formatDate`). */
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** An instant as `15 Dec 2026, 5:00 pm` in society time (12-hour clock, lower-case am/pm, as the app shows times). */
export function formatWhen(v: Date | string, tz = 'Asia/Kolkata'): string {
  const d = v instanceof Date ? v : new Date(v);
  if (Number.isNaN(d.getTime())) return '';
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      year: 'numeric',
      month: 'numeric',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(d)
      .map(x => [x.type, x.value]),
  );
  const h = Number(p.hour);
  return `${p.day} ${MONTHS[Number(p.month) - 1]} ${p.year}, ${h % 12 || 12}:${p.minute} ${h < 12 ? 'am' : 'pm'}`;
}

const people = (n: number): Words =>
  n === 1
    ? w('1 person', '1 व्यक्ति', '1 व्यक्ती', '1 વ્યક્તિ')
    : w(`${n} people`, `${n} लोग`, `${n} लोक`, `${n} લોકો`);
/** ` Fee ₹500.` (leading space), or nothing for a free event. */
const fee = (paise: number): Words => {
  if (!paise || paise <= 0) return w('', '', '', '');
  const m = formatMoney(paise);
  return w(` Fee ${m}.`, ` शुल्क ${m}।`, ` शुल्क ${m}.`, ` ફી ${m}.`);
};
/** Posting ban end: `until 15 Dec 2026, 5:00 pm` or until it is lifted. */
const banEnd = (endsAt: unknown): Words => {
  const t = endsAt ? formatWhen(endsAt as string) : '';
  return t
    ? w(`until ${t}`, `${t} तक`, `${t} पर्यंत`, `${t} સુધી`)
    : w('until a moderator lifts it', 'रोक हटने तक', 'बंदी उठेपर्यंत', 'પ્રતિબંધ હટે ત્યાં સુધી');
};

/** The display variables a text may use, declared in each template's variables (all optional strings). */
export const WORD_VARS = [
  'targetText',
  'kindText',
  'reasonCodeText',
  'decisionText',
  'bookingStatusText',
  'hiddenReasonText',
  'peopleText',
  'feeText',
  'banEndText',
] as const;
export type WordVar = (typeof WORD_VARS)[number];
/** Locale-free display variables (the same in every language). */
export const TIME_VARS = ['startAtText', 'expiresAtText'] as const;

/** Variable names of one display word in every locale: `targetText`, `targetTextHi`, ... */
export const localeNames = (name: WordVar): string[] => LOCS.map(l => `${name}${LOCALE_SUFFIX[l]}`);

/** Adds the display variables for `data` (raw values stay, so a template that still uses them renders as before). */
export function notifyWords(templateKey: string, data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...data };
  const put = (name: WordVar, words: Words | null) => {
    if (!words) return;
    for (const l of LOCS) out[`${name}${LOCALE_SUFFIX[l]}`] = words[l];
  };
  put('targetText', lookup(TARGET, data.targetType));
  put('kindText', lookup(TARGET, data.kind));
  put('reasonCodeText', lookup(REASON, data.reasonCode));
  put('decisionText', lookup(DECISION, data.decision));
  put('bookingStatusText', lookup(BOOKING, data.bookingStatus));
  if (templateKey === 'community.content_hidden') put('hiddenReasonText', lookup(HIDDEN_REASON, data.reason));
  if (typeof data.headCount === 'number') put('peopleText', people(data.headCount));
  if ('feePaise' in data) put('feeText', fee(Number(data.feePaise ?? 0)));
  if (templateKey === 'community.posting_banned') put('banEndText', banEnd(data.endsAt));
  if (data.startAt) out.startAtText = formatWhen(data.startAt as string);
  if (data.expiresAt) out.expiresAtText = formatWhen(data.expiresAt as string);
  return out;
}
