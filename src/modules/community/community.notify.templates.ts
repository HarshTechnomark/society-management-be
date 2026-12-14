import { registerTemplates } from '../communication/communication.public';
import type { Channel } from '../communication/communication.constants';
import type { TemplateDefinition, VariablesSchema } from '../communication/communication.types';
import { NOTIFY_CATEGORY, type CommunityTemplateKey } from './community.constants';
import { TIME_VARS, localeNames, type WordVar } from './community.notify.words';

/**
 * Section 10: the 37 `community.*` templates, registered with module 16 (module key `26`, category COMMUNITY, deliveryClass STANDARD,
 * `countsTowardLimit` true; no template defaults to SMS or WhatsApp). Texts in English, Hindi, Marathi and Gujarati.
 *
 * Deep link (README 5): resident templates open `{{link}}` (resident app path); moderator templates (`audience: 'ADMIN'`) open
 * `{{adminLink}}` (admin app path). Variables other than the link are optional so a sender that leaves one out still delivers; unknown
 * data keys are ignored by module 16. Texts never carry phone numbers except `buyerMobile` of `listing_interest` (BR-26-47).
 */
const str = (maxLength = 120) => ({ type: 'string' as const, required: false, maxLength });
const LINK = { link: { type: 'url' as const, required: true } };
const ADMIN_LINK = { adminLink: { type: 'url' as const, required: true } };
const IN_APP: Channel[] = ['IN_APP'];
const PUSH: Channel[] = ['IN_APP', 'PUSH'];

type T = [title: string, body: string];
interface Texts {
  en: T;
  hi: T;
  mr: T;
  gu: T;
}

function def(
  key: CommunityTemplateKey,
  channels: Channel[],
  vars: VariablesSchema,
  sample: Record<string, unknown>,
  t: Texts,
  admin = false,
): TemplateDefinition {
  const push = channels.includes('PUSH');
  const texts = ([title, body]: T) => ({
    inAppTitle: title,
    inAppBody: body,
    ...(push ? { pushTitle: title, pushBody: body } : {}),
  });
  return {
    key,
    scope: 'SOCIETY',
    category: NOTIFY_CATEGORY,
    deliveryClass: 'STANDARD',
    defaultChannels: channels,
    allowedChannels: ['IN_APP', 'PUSH'],
    variables: { ...vars, ...(admin ? ADMIN_LINK : LINK) },
    sample: {
      ...sample,
      ...(admin ? { adminLink: '/community/moderation/pending' } : { link: '/community/posts/1' }),
    },
    countsTowardLimit: true,
    sendWhenClosed: false,
    deepLink: admin ? '{{adminLink}}' : '{{link}}',
    ...(admin ? { audience: 'ADMIN' as const } : {}),
    text: { 'en-IN': texts(t.en), 'hi-IN': texts(t.hi), 'mr-IN': texts(t.mr), 'gu-IN': texts(t.gu) },
  };
}

/** Display words added by `notifyWords()` (community.notify.words.ts): one optional string per locale (`targetText`, `targetTextHi`, ...). */
const words = (...names: WordVar[]): VariablesSchema =>
  Object.fromEntries(names.flatMap(nm => localeNames(nm)).map(k => [k, str(160)]));
const times = Object.fromEntries(TIME_VARS.map(k => [k, str(40)])) as VariablesSchema;

const target = { targetType: str(20), ...words('targetText') };
const sampleTarget = { targetType: 'POST', targetText: 'post' };

export const COMMUNITY_TEMPLATES: TemplateDefinition[] = [
  // ------------------------------------------------------------------ posts and moderation
  def(
    'community.post_comment',
    PUSH,
    { commenterName: str(60), excerpt: str(60) },
    { commenterName: 'Arjun M.', excerpt: 'Thanks, saved his number.' },
    {
      en: ['New comment', '{{commenterName}}: {{excerpt}}'],
      hi: ['नई टिप्पणी', '{{commenterName}}: {{excerpt}}'],
      mr: ['नवीन प्रतिक्रिया', '{{commenterName}}: {{excerpt}}'],
      gu: ['નવી ટિપ્પણી', '{{commenterName}}: {{excerpt}}'],
    },
  ),
  def(
    'community.post_pending_review',
    IN_APP,
    { kind: str(20), ...words('kindText'), authorName: str(60), unitLabel: str(30) },
    { kind: 'POST', kindText: 'post', authorName: 'Tara N.', unitLabel: 'A-103' },
    {
      en: ['Waiting for review', 'A new {{kindText}} by {{authorName}} {{unitLabel}} needs approval.'],
      hi: ['समीक्षा बाकी', '{{authorName}} {{unitLabel}} का {{kindTextHi}} स्वीकृति की प्रतीक्षा में है।'],
      mr: ['पुनरावलोकन बाकी', '{{authorName}} {{unitLabel}} यांचे {{kindTextMr}} मंजुरीच्या प्रतीक्षेत आहे.'],
      gu: ['સમીક્ષા બાકી', '{{authorName}} {{unitLabel}} નું {{kindTextGu}} મંજૂરીની રાહ જુએ છે.'],
    },
    true,
  ),
  def(
    'community.safety_alert_posted',
    PUSH,
    { authorName: str(60), excerpt: str(60) },
    { authorName: 'Priya S.', excerpt: 'Stray dog near gate 2' },
    {
      en: ['Safety alert posted', '{{authorName}}: {{excerpt}}'],
      hi: ['सुरक्षा चेतावनी पोस्ट', '{{authorName}}: {{excerpt}}'],
      mr: ['सुरक्षा इशारा पोस्ट', '{{authorName}}: {{excerpt}}'],
      gu: ['સુરક્ષા ચેતવણી પોસ્ટ', '{{authorName}}: {{excerpt}}'],
    },
    true,
  ),
  def(
    'community.report_received',
    IN_APP,
    { ...target, reasonCode: str(20), ...words('reasonCodeText') },
    { ...sampleTarget, reasonCode: 'SPAM', reasonCodeText: 'spam' },
    {
      en: ['Content reported', 'A {{targetText}} was reported ({{reasonCodeText}}).'],
      hi: ['सामग्री की शिकायत', 'एक {{targetTextHi}} की शिकायत हुई ({{reasonCodeTextHi}})।'],
      mr: ['मजकुराची तक्रार', 'एका {{targetTextMr}} ची तक्रार झाली ({{reasonCodeTextMr}}).'],
      gu: ['સામગ્રીની ફરિયાદ', 'એક {{targetTextGu}} ની ફરિયાદ થઈ ({{reasonCodeTextGu}}).'],
    },
    true,
  ),
  def(
    'community.content_auto_hidden',
    PUSH,
    { ...target, reportUnits: { type: 'number', required: false } },
    { ...sampleTarget, reportUnits: 3 },
    {
      en: [
        'Content hidden by reports',
        'A {{targetText}} was hidden after reports from {{reportUnits}} flats. Please review.',
      ],
      hi: [
        'शिकायतों से सामग्री छिपी',
        '{{reportUnits}} फ्लैटों की शिकायत के बाद एक {{targetTextHi}} छिपाया गया। कृपया देखें।',
      ],
      mr: [
        'तक्रारींमुळे मजकूर लपवला',
        '{{reportUnits}} सदनिकांच्या तक्रारीनंतर एक {{targetTextMr}} लपवले. कृपया पाहा.',
      ],
      gu: [
        'ફરિયાદોથી સામગ્રી છુપાઈ',
        '{{reportUnits}} ફ્લેટની ફરિયાદ પછી એક {{targetTextGu}} છુપાવાયું. કૃપા કરી જુઓ.',
      ],
    },
    true,
  ),
  def(
    'community.content_hidden',
    IN_APP,
    { ...target, reason: str(300), ...words('hiddenReasonText') },
    { ...sampleTarget, reason: 'REPORTS', hiddenReasonText: 'Neighbours reported it.' },
    {
      en: ['Your content was hidden', 'Your {{targetText}} is hidden for review. {{hiddenReasonText}}'],
      hi: [
        'आपकी सामग्री छिपाई गई',
        'आपका {{targetTextHi}} समीक्षा के लिए छिपाया गया है। {{hiddenReasonTextHi}}',
      ],
      mr: ['तुमचा मजकूर लपवला', 'तुमचे {{targetTextMr}} पुनरावलोकनासाठी लपवले आहे. {{hiddenReasonTextMr}}'],
      gu: [
        'તમારી સામગ્રી છુપાવાઈ',
        'તમારું {{targetTextGu}} સમીક્ષા માટે છુપાવાયું છે. {{hiddenReasonTextGu}}',
      ],
    },
  ),
  def('community.content_restored', IN_APP, target, sampleTarget, {
    en: ['Your content is back', 'Your {{targetText}} is visible again.'],
    hi: ['आपकी सामग्री वापस', 'आपका {{targetTextHi}} फिर से दिख रहा है।'],
    mr: ['तुमचा मजकूर परत', 'तुमचे {{targetTextMr}} पुन्हा दिसत आहे.'],
    gu: ['તમારી સામગ્રી પાછી', 'તમારું {{targetTextGu}} ફરી દેખાય છે.'],
  }),
  def(
    'community.content_removed',
    PUSH,
    { ...target, note: str(300) },
    { ...sampleTarget, note: 'Personal attack on a neighbour' },
    {
      en: ['Your content was removed', 'A moderator removed your {{targetText}}: {{note}}'],
      hi: ['आपकी सामग्री हटाई गई', 'मॉडरेटर ने आपका {{targetTextHi}} हटाया: {{note}}'],
      mr: ['तुमचा मजकूर काढला', 'मॉडरेटरने तुमचे {{targetTextMr}} काढले: {{note}}'],
      gu: ['તમારી સામગ્રી દૂર કરાઈ', 'મોડરેટરે તમારું {{targetTextGu}} દૂર કર્યું: {{note}}'],
    },
  ),
  def('community.content_approved', IN_APP, target, sampleTarget, {
    en: ['Approved', 'Your {{targetText}} is now published.'],
    hi: ['स्वीकृत', 'आपका {{targetTextHi}} अब प्रकाशित है।'],
    mr: ['मंजूर', 'तुमचे {{targetTextMr}} आता प्रकाशित झाले.'],
    gu: ['મંજૂર', 'તમારું {{targetTextGu}} હવે પ્રકાશિત છે.'],
  }),
  def(
    'community.content_rejected',
    IN_APP,
    { ...target, note: str(300) },
    { ...sampleTarget, note: 'Not about our society' },
    {
      en: ['Not approved', 'Your {{targetText}} was not approved: {{note}}'],
      hi: ['स्वीकृत नहीं', 'आपका {{targetTextHi}} स्वीकृत नहीं हुआ: {{note}}'],
      mr: ['मंजूर नाही', 'तुमचे {{targetTextMr}} मंजूर झाले नाही: {{note}}'],
      gu: ['મંજૂર નથી', 'તમારું {{targetTextGu}} મંજૂર થયું નથી: {{note}}'],
    },
  ),
  def(
    'community.warning_issued',
    PUSH,
    { reasonCode: str(20), ...words('reasonCodeText'), note: str(300) },
    { reasonCode: 'ABUSE', reasonCodeText: 'abuse', note: 'Please keep comments polite' },
    {
      en: ['Community warning', 'You received a warning ({{reasonCodeText}}): {{note}}'],
      hi: ['सामुदायिक चेतावनी', 'आपको चेतावनी मिली ({{reasonCodeTextHi}}): {{note}}'],
      mr: ['समुदाय इशारा', 'तुम्हाला इशारा मिळाला ({{reasonCodeTextMr}}): {{note}}'],
      gu: ['સમુદાય ચેતવણી', 'તમને ચેતવણી મળી ({{reasonCodeTextGu}}): {{note}}'],
    },
  ),
  def(
    'community.posting_banned',
    PUSH,
    { endsAt: { type: 'datetime', required: false }, ...words('banEndText'), note: str(300) },
    { endsAt: '2026-11-30T18:29:59.999Z', banEndText: 'until 30 Nov 2026, 11:59 pm', note: 'Repeated abuse' },
    {
      en: ['Posting paused', 'You cannot post in the community {{banEndText}}. {{note}}'],
      hi: ['पोस्टिंग रोकी गई', '{{banEndTextHi}} आप समुदाय में पोस्ट नहीं कर सकते। {{note}}'],
      mr: ['पोस्टिंग थांबवले', '{{banEndTextMr}} तुम्ही समुदायात पोस्ट करू शकत नाही. {{note}}'],
      gu: ['પોસ્ટિંગ રોકાયું', '{{banEndTextGu}} તમે સમુદાયમાં પોસ્ટ કરી શકતા નથી. {{note}}'],
    },
  ),
  def(
    'community.posting_ban_lifted',
    IN_APP,
    {},
    {},
    {
      en: ['You can post again', 'Your community posting restriction has been lifted.'],
      hi: ['आप फिर पोस्ट कर सकते हैं', 'आपकी पोस्टिंग पाबंदी हटा दी गई है।'],
      mr: ['तुम्ही पुन्हा पोस्ट करू शकता', 'तुमची पोस्टिंग मर्यादा काढली आहे.'],
      gu: ['તમે ફરી પોસ્ટ કરી શકો છો', 'તમારી પોસ્ટિંગ મર્યાદા દૂર કરાઈ છે.'],
    },
  ),
  // ------------------------------------------------------------------ events and RSVPs
  def(
    'community.event_published',
    PUSH,
    { title: str(120), startAt: { type: 'datetime', required: false }, ...times, venueName: str(160) },
    { title: 'Diwali Get-together', startAt: '2026-11-08T13:30:00.000Z', venueName: 'Clubhouse' },
    {
      en: ['New event: {{title}}', '{{startAtText}} at {{venueName}}. RSVP in the app.'],
      hi: ['नया कार्यक्रम: {{title}}', '{{startAtText}}, {{venueName}}। ऐप में RSVP करें।'],
      mr: ['नवीन कार्यक्रम: {{title}}', '{{startAtText}}, {{venueName}}. ॲपमध्ये RSVP करा.'],
      gu: ['નવો કાર્યક્રમ: {{title}}', '{{startAtText}}, {{venueName}}. એપમાં RSVP કરો.'],
    },
  ),
  def(
    'community.event_proposal_pending',
    IN_APP,
    { title: str(120), organiserName: str(60) },
    { title: 'Yoga on the terrace', organiserName: 'Meera K.' },
    {
      en: ['Event proposal', '{{organiserName}} proposed "{{title}}". Review it.'],
      hi: ['कार्यक्रम प्रस्ताव', '{{organiserName}} ने "{{title}}" प्रस्तावित किया। देखें।'],
      mr: ['कार्यक्रम प्रस्ताव', '{{organiserName}} यांनी "{{title}}" प्रस्तावित केले. पाहा.'],
      gu: ['કાર્યક્રમ પ્રસ્તાવ', '{{organiserName}} એ "{{title}}" પ્રસ્તાવિત કર્યું. જુઓ.'],
    },
    true,
  ),
  def(
    'community.event_proposal_decided',
    IN_APP,
    { title: str(120), decision: str(20), ...words('decisionText'), note: str(300) },
    { title: 'Yoga on the terrace', decision: 'APPROVED', decisionText: 'approved', note: 'Enjoy' },
    {
      en: ['Event proposal {{decisionText}}', '"{{title}}" was {{decisionText}}. {{note}}'],
      hi: ['कार्यक्रम प्रस्ताव {{decisionTextHi}}', '"{{title}}": {{decisionTextHi}}। {{note}}'],
      mr: ['कार्यक्रम प्रस्ताव {{decisionTextMr}}', '"{{title}}": {{decisionTextMr}}. {{note}}'],
      gu: ['કાર્યક્રમ પ્રસ્તાવ {{decisionTextGu}}', '"{{title}}": {{decisionTextGu}}. {{note}}'],
    },
  ),
  def(
    'community.event_updated',
    PUSH,
    { title: str(120), startAt: { type: 'datetime', required: false }, ...times, venueName: str(160) },
    { title: 'Diwali Get-together', startAt: '2026-11-08T14:30:00.000Z', venueName: 'Clubhouse' },
    {
      en: ['Event changed: {{title}}', 'Now {{startAtText}} at {{venueName}}.'],
      hi: ['कार्यक्रम बदला: {{title}}', 'अब {{startAtText}}, {{venueName}}।'],
      mr: ['कार्यक्रम बदलला: {{title}}', 'आता {{startAtText}}, {{venueName}}.'],
      gu: ['કાર્યક્રમ બદલાયો: {{title}}', 'હવે {{startAtText}}, {{venueName}}.'],
    },
  ),
  def(
    'community.event_cancelled',
    PUSH,
    { title: str(120), reason: str(300) },
    { title: 'Diwali Get-together', reason: 'Heavy rain expected' },
    {
      en: ['Event cancelled: {{title}}', '{{reason}}. Any fee paid will be reversed.'],
      hi: ['कार्यक्रम रद्द: {{title}}', '{{reason}}। चुकाया शुल्क वापस होगा।'],
      mr: ['कार्यक्रम रद्द: {{title}}', '{{reason}}. भरलेले शुल्क परत होईल.'],
      gu: ['કાર્યક્રમ રદ: {{title}}', '{{reason}}. ભરેલી ફી પરત થશે.'],
    },
  ),
  def(
    'community.event_reminder',
    PUSH,
    { title: str(120), startAt: { type: 'datetime', required: false }, ...times, venueName: str(160) },
    { title: 'Diwali Get-together', startAt: '2026-11-08T13:30:00.000Z', venueName: 'Clubhouse' },
    {
      en: ['Reminder: {{title}}', '{{startAtText}} at {{venueName}}.'],
      hi: ['याद दिलाना: {{title}}', '{{startAtText}}, {{venueName}}।'],
      mr: ['आठवण: {{title}}', '{{startAtText}}, {{venueName}}.'],
      gu: ['યાદ અપાવવું: {{title}}', '{{startAtText}}, {{venueName}}.'],
    },
  ),
  def(
    'community.event_venue_problem',
    PUSH,
    { title: str(120), bookingStatus: str(20), ...words('bookingStatusText') },
    { title: 'Diwali Get-together', bookingStatus: 'CANCELLED', bookingStatusText: 'cancelled' },
    {
      en: [
        'Venue problem: {{title}}',
        'The venue booking is now {{bookingStatusText}}. Please fix the venue.',
      ],
      hi: ['स्थान समस्या: {{title}}', 'स्थान बुकिंग अब {{bookingStatusTextHi}} है। कृपया स्थान ठीक करें।'],
      mr: ['ठिकाण समस्या: {{title}}', 'ठिकाण बुकिंग आता {{bookingStatusTextMr}} आहे. कृपया ठिकाण बदला.'],
      gu: ['સ્થળ સમસ્યા: {{title}}', 'સ્થળ બુકિંગ હવે {{bookingStatusTextGu}} છે. કૃપા કરી સ્થળ સુધારો.'],
    },
  ),
  def(
    'community.rsvp_confirmed',
    IN_APP,
    {
      title: str(120),
      headCount: { type: 'number', required: false },
      feePaise: { type: 'money', required: false },
      ...words('peopleText', 'feeText'),
    },
    {
      title: 'Diwali Get-together',
      headCount: 2,
      feePaise: 50000,
      peopleText: '2 people',
      feeText: ' Fee ₹500.',
    },
    {
      en: ['You are going', '{{title}}: {{peopleText}}.{{feeText}}'],
      hi: ['आप जा रहे हैं', '{{title}}: {{peopleTextHi}}।{{feeTextHi}}'],
      mr: ['तुम्ही जात आहात', '{{title}}: {{peopleTextMr}}.{{feeTextMr}}'],
      gu: ['તમે જઈ રહ્યા છો', '{{title}}: {{peopleTextGu}}.{{feeTextGu}}'],
    },
  ),
  def(
    'community.rsvp_waitlisted',
    IN_APP,
    { title: str(120), position: { type: 'number', required: false } },
    { title: 'Diwali Get-together', position: 3 },
    {
      en: ['On the waitlist', '{{title}}: you are number {{position}} on the waitlist.'],
      hi: ['प्रतीक्षा सूची में', '{{title}}: आप प्रतीक्षा सूची में {{position}} नंबर पर हैं।'],
      mr: ['प्रतीक्षा यादीत', '{{title}}: तुम्ही प्रतीक्षा यादीत {{position}} क्रमांकावर आहात.'],
      gu: ['રાહ યાદીમાં', '{{title}}: તમે રાહ યાદીમાં {{position}} નંબરે છો.'],
    },
  ),
  def(
    'community.rsvp_promoted',
    PUSH,
    {
      title: str(120),
      headCount: { type: 'number', required: false },
      feePaise: { type: 'money', required: false },
      ...words('peopleText', 'feeText'),
    },
    {
      title: 'Diwali Get-together',
      headCount: 2,
      feePaise: 50000,
      peopleText: '2 people',
      feeText: ' Fee ₹500.',
    },
    {
      en: ['A seat opened up', 'You are now going to {{title}} ({{peopleText}}).{{feeText}}'],
      hi: ['जगह मिल गई', 'अब आप {{title}} में जा रहे हैं ({{peopleTextHi}})।{{feeTextHi}}'],
      mr: ['जागा मिळाली', 'तुम्ही आता {{title}} ला जात आहात ({{peopleTextMr}}).{{feeTextMr}}'],
      gu: ['જગ્યા મળી', 'તમે હવે {{title}} માં જઈ રહ્યા છો ({{peopleTextGu}}).{{feeTextGu}}'],
    },
  ),
  def(
    'community.rsvp_removed',
    PUSH,
    { title: str(120), reason: str(300) },
    { title: 'Diwali Get-together', reason: 'Duplicate booking' },
    {
      en: ['RSVP cancelled', 'The organiser cancelled your RSVP for {{title}}: {{reason}}'],
      hi: ['RSVP रद्द', 'आयोजक ने {{title}} के लिए आपका RSVP रद्द किया: {{reason}}'],
      mr: ['RSVP रद्द', 'आयोजकांनी {{title}} साठी तुमचा RSVP रद्द केला: {{reason}}'],
      gu: ['RSVP રદ', 'આયોજકે {{title}} માટે તમારું RSVP રદ કર્યું: {{reason}}'],
    },
  ),
  // ------------------------------------------------------------------ marketplace
  def(
    'community.listing_pending_review',
    IN_APP,
    { title: str(100), sellerName: str(60) },
    { title: 'Study table', sellerName: 'Arjun M.' },
    {
      en: ['Listing waiting', '"{{title}}" by {{sellerName}} needs approval.'],
      hi: ['लिस्टिंग प्रतीक्षा में', '{{sellerName}} की "{{title}}" स्वीकृति की प्रतीक्षा में है।'],
      mr: ['जाहिरात प्रतीक्षेत', '{{sellerName}} यांची "{{title}}" मंजुरीच्या प्रतीक्षेत आहे.'],
      gu: ['લિસ્ટિંગ રાહમાં', '{{sellerName}} નું "{{title}}" મંજૂરીની રાહ જુએ છે.'],
    },
    true,
  ),
  def(
    'community.listing_expiring',
    PUSH,
    { title: str(100), expiresAt: { type: 'datetime', required: false }, ...times },
    { title: 'Study table', expiresAt: '2026-11-29T08:00:00.000Z' },
    {
      en: ['Listing ends soon', '"{{title}}" ends on {{expiresAtText}}. Renew it if it is still available.'],
      hi: [
        'लिस्टिंग जल्द समाप्त',
        '"{{title}}" {{expiresAtText}} को समाप्त होगी। उपलब्ध हो तो नवीनीकरण करें।',
      ],
      mr: ['जाहिरात लवकरच संपेल', '"{{title}}" {{expiresAtText}} ला संपेल. उपलब्ध असल्यास नूतनीकरण करा.'],
      gu: ['લિસ્ટિંગ જલ્દી પૂરું', '"{{title}}" {{expiresAtText}} એ પૂરું થશે. ઉપલબ્ધ હોય તો રિન્યૂ કરો.'],
    },
  ),
  def(
    'community.listing_expired',
    IN_APP,
    { title: str(100) },
    { title: 'Study table' },
    {
      en: ['Listing ended', '"{{title}}" has expired. You can renew it.'],
      hi: ['लिस्टिंग समाप्त', '"{{title}}" समाप्त हो गई। आप नवीनीकरण कर सकते हैं।'],
      mr: ['जाहिरात संपली', '"{{title}}" संपली. तुम्ही नूतनीकरण करू शकता.'],
      gu: ['લિસ્ટિંગ પૂરું', '"{{title}}" પૂરું થયું. તમે રિન્યૂ કરી શકો છો.'],
    },
  ),
  def(
    'community.listing_interest',
    IN_APP,
    {
      listingTitle: str(100),
      buyerName: str(60),
      buyerUnitLabel: str(30),
      message: str(200),
      buyerMobile: str(20),
    },
    {
      listingTitle: 'Study table',
      buyerName: 'Tara N.',
      buyerUnitLabel: 'A-103',
      message: 'Is it still available?',
      buyerMobile: '9820012345',
    },
    {
      en: ['Interest in "{{listingTitle}}"', '{{buyerName}} {{buyerUnitLabel}}: {{message}} {{buyerMobile}}'],
      hi: ['"{{listingTitle}}" में रुचि', '{{buyerName}} {{buyerUnitLabel}}: {{message}} {{buyerMobile}}'],
      mr: ['"{{listingTitle}}" मध्ये रस', '{{buyerName}} {{buyerUnitLabel}}: {{message}} {{buyerMobile}}'],
      gu: ['"{{listingTitle}}" માં રસ', '{{buyerName}} {{buyerUnitLabel}}: {{message}} {{buyerMobile}}'],
    },
  ),
  // ------------------------------------------------------------------ groups
  def(
    'community.group_pending_review',
    IN_APP,
    { groupName: str(60), creatorName: str(60) },
    { groupName: 'Terrace Gardeners', creatorName: 'Priya S.' },
    {
      en: ['New group waiting', '{{creatorName}} wants to start "{{groupName}}".'],
      hi: ['नया समूह प्रतीक्षा में', '{{creatorName}} "{{groupName}}" शुरू करना चाहते हैं।'],
      mr: ['नवीन गट प्रतीक्षेत', '{{creatorName}} यांना "{{groupName}}" सुरू करायचा आहे.'],
      gu: ['નવું જૂથ રાહમાં', '{{creatorName}} "{{groupName}}" શરૂ કરવા માંગે છે.'],
    },
    true,
  ),
  def(
    'community.group_decided',
    IN_APP,
    { groupName: str(60), decision: str(20), ...words('decisionText'), note: str(300) },
    { groupName: 'Terrace Gardeners', decision: 'APPROVED', decisionText: 'approved', note: 'Welcome' },
    {
      en: ['Group {{decisionText}}', '"{{groupName}}" was {{decisionText}}. {{note}}'],
      hi: ['समूह {{decisionTextHi}}', '"{{groupName}}": {{decisionTextHi}}। {{note}}'],
      mr: ['गट {{decisionTextMr}}', '"{{groupName}}": {{decisionTextMr}}. {{note}}'],
      gu: ['જૂથ {{decisionTextGu}}', '"{{groupName}}": {{decisionTextGu}}. {{note}}'],
    },
  ),
  def(
    'community.group_join_request',
    PUSH,
    { groupName: str(60), requesterName: str(60), unitLabel: str(30) },
    { groupName: 'Terrace Gardeners', requesterName: 'Tara N.', unitLabel: 'A-103' },
    {
      en: ['Join request', '{{requesterName}} {{unitLabel}} wants to join "{{groupName}}".'],
      hi: ['जुड़ने का अनुरोध', '{{requesterName}} {{unitLabel}} "{{groupName}}" से जुड़ना चाहते हैं।'],
      mr: [
        'सामील होण्याची विनंती',
        '{{requesterName}} {{unitLabel}} यांना "{{groupName}}" मध्ये सामील व्हायचे आहे.',
      ],
      gu: ['જોડાવાની વિનંતી', '{{requesterName}} {{unitLabel}} "{{groupName}}" માં જોડાવા માંગે છે.'],
    },
  ),
  def(
    'community.group_join_decided',
    PUSH,
    { groupName: str(60), decision: str(20), ...words('decisionText') },
    { groupName: 'Terrace Gardeners', decision: 'APPROVED', decisionText: 'approved' },
    {
      en: ['Join request {{decisionText}}', 'Your request to join "{{groupName}}" was {{decisionText}}.'],
      hi: ['अनुरोध {{decisionTextHi}}', '"{{groupName}}" से जुड़ने का आपका अनुरोध: {{decisionTextHi}}।'],
      mr: [
        'विनंती {{decisionTextMr}}',
        '"{{groupName}}" मध्ये सामील होण्याची तुमची विनंती: {{decisionTextMr}}.',
      ],
      gu: ['વિનંતી {{decisionTextGu}}', '"{{groupName}}" માં જોડાવાની તમારી વિનંતી: {{decisionTextGu}}.'],
    },
  ),
  def(
    'community.group_removed',
    IN_APP,
    { groupName: str(60), reason: str(200) },
    { groupName: 'Terrace Gardeners', reason: 'Repeated off-topic posts' },
    {
      en: ['Removed from a group', 'You were removed from "{{groupName}}": {{reason}}'],
      hi: ['समूह से हटाया गया', 'आपको "{{groupName}}" से हटाया गया: {{reason}}'],
      mr: ['गटातून काढले', 'तुम्हाला "{{groupName}}" मधून काढले: {{reason}}'],
      gu: ['જૂથમાંથી દૂર', 'તમને "{{groupName}}" માંથી દૂર કરાયા: {{reason}}'],
    },
  ),
  def(
    'community.group_archived',
    IN_APP,
    { groupName: str(60) },
    { groupName: 'Terrace Gardeners' },
    {
      en: ['Group archived', '"{{groupName}}" is now read only.'],
      hi: ['समूह संग्रहित', '"{{groupName}}" अब केवल पढ़ने के लिए है।'],
      mr: ['गट संग्रहित', '"{{groupName}}" आता फक्त वाचण्यासाठी आहे.'],
      gu: ['જૂથ આર્કાઇવ', '"{{groupName}}" હવે ફક્ત વાંચવા માટે છે.'],
    },
  ),
  // ------------------------------------------------------------------ lost and found
  def(
    'community.lostfound_claim',
    PUSH,
    { title: str(100), claimantName: str(60), claimantUnitLabel: str(30), message: str(500) },
    {
      title: 'Bunch of keys',
      claimantName: 'Tara N.',
      claimantUnitLabel: 'A-103',
      message: 'These are mine, blue tag',
    },
    {
      en: ['Response to "{{title}}"', '{{claimantName}} {{claimantUnitLabel}}: {{message}}'],
      hi: ['"{{title}}" पर जवाब', '{{claimantName}} {{claimantUnitLabel}}: {{message}}'],
      mr: ['"{{title}}" वर प्रतिसाद', '{{claimantName}} {{claimantUnitLabel}}: {{message}}'],
      gu: ['"{{title}}" પર જવાબ', '{{claimantName}} {{claimantUnitLabel}}: {{message}}'],
    },
  ),
  def(
    'community.lostfound_claim_decided',
    PUSH,
    { title: str(100), decision: str(20), ...words('decisionText'), note: str(200) },
    { title: 'Bunch of keys', decision: 'ACCEPTED', decisionText: 'accepted', note: 'Collect from D-104' },
    {
      en: ['"{{title}}": claim {{decisionText}}', 'The claim was {{decisionText}}. {{note}}'],
      hi: ['"{{title}}": दावा {{decisionTextHi}}', 'दावा {{decisionTextHi}}। {{note}}'],
      mr: ['"{{title}}": दावा {{decisionTextMr}}', 'दावा {{decisionTextMr}}. {{note}}'],
      gu: ['"{{title}}": દાવો {{decisionTextGu}}', 'દાવો {{decisionTextGu}}. {{note}}'],
    },
  ),
  def(
    'community.lostfound_closed',
    IN_APP,
    { title: str(100), note: str(300) },
    { title: 'Bunch of keys', note: 'Collected by Tara N. at the desk' },
    {
      en: ['Item returned', '"{{title}}" was marked returned. {{note}}'],
      hi: ['वस्तु लौटाई गई', '"{{title}}" लौटाई गई के रूप में दर्ज। {{note}}'],
      mr: ['वस्तू परत केली', '"{{title}}" परत केल्याची नोंद झाली. {{note}}'],
      gu: ['વસ્તુ પરત', '"{{title}}" પરત થયાની નોંધ થઈ. {{note}}'],
    },
  ),
];

let registered = false;
/** Idempotent: registers the definitions once per process (replaces the module 16 future-registry metadata of the same keys). */
export function registerCommunityTemplates(): void {
  if (registered) return;
  registerTemplates('26', COMMUNITY_TEMPLATES);
  registered = true;
}
registerCommunityTemplates();
