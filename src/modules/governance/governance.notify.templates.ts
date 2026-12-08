import { registerTemplates, type TemplateDefinition } from '../communication/communication.public';
import type { Channel, DeliveryClass } from '../communication/communication.constants';
import type { VariablesSchema } from '../communication/communication.types';
import { MODULE_NO, NOTIFY, type GovernanceTemplateKey } from './governance.constants';

/**
 * Section 10: the 24 `governance.*` templates (README D7), registered in module 16's registry (module key `22`), category GOVERNANCE. English
 * and Hindi texts. Deep link: every template's link is the `link` variable (README 3.6): the caller passes `/me/...` for residents and
 * `/governance/...` for members, so one template serves both apps. Texts never name who voted or what anyone chose.
 */
const s = (maxLength = 120, required = false) => ({ type: 'string' as const, required, maxLength });
const link = s(200, true);

interface Texts {
  title: string;
  body: string;
  push?: string;
}
function def(
  key: GovernanceTemplateKey,
  deliveryClass: DeliveryClass,
  defaultChannels: Channel[],
  vars: VariablesSchema,
  sample: Record<string, unknown>,
  en: Texts,
  hi: Texts,
): TemplateDefinition {
  const has = (c: Channel) => defaultChannels.includes(c);
  const texts = (t: Texts) => ({
    inAppTitle: t.title,
    inAppBody: t.body,
    ...(has('PUSH') ? { pushTitle: t.title, pushBody: t.push ?? t.body } : {}),
    ...(has('SMS') ? { smsBody: `${t.title}: ${t.push ?? t.body}` } : {}),
    ...(has('EMAIL') ? { emailSubject: t.title, emailText: t.body } : {}),
    ...(has('WHATSAPP')
      ? { whatsappTemplateName: key.replace(/\./g, '_'), whatsappCategory: 'UTILITY' as const }
      : {}),
  });
  return {
    key,
    scope: 'SOCIETY',
    category: 'GOVERNANCE',
    deliveryClass,
    defaultChannels,
    // module 16 section 10.2: SAFETY and TRANSACTIONAL keys also allow SMS as a fallback channel
    allowedChannels: [
      ...new Set<Channel>([
        ...defaultChannels,
        'IN_APP',
        ...(deliveryClass === 'SAFETY' || deliveryClass === 'TRANSACTIONAL' ? (['SMS'] as const) : []),
      ]),
    ],
    variables: { ...vars, link },
    sample: { ...sample, link: '/me/meetings/1' },
    countsTowardLimit: deliveryClass === 'STANDARD',
    sendWhenClosed: false,
    deepLink: '{{link}}',
    text: { 'en-IN': texts(en), 'hi-IN': texts(hi) },
  };
}

const meetingVars: VariablesSchema = {
  meetingId: { type: 'number', required: true },
  meetingNo: s(30),
  title: s(200, true),
  meetingType: s(20),
  startsAt: s(40, true),
  venue: s(200),
  reason: s(300),
};
const meetingSample = {
  meetingId: 1,
  meetingNo: 'MTG/2026-27/0004',
  title: 'Managing committee meeting',
  meetingType: 'COMMITTEE',
  startsAt: '21 Dec 2026, 19:00',
  venue: 'Clubhouse',
  reason: 'The chairman is travelling',
};
const pollVars: VariablesSchema = {
  pollId: { type: 'number', required: true },
  title: s(200, true),
  closesAt: s(40),
};
const pollSample = { pollId: 1, title: 'Repaint the building in 2027?', closesAt: '14 Dec 2026, 18:00' };
const electionVars: VariablesSchema = {
  electionId: { type: 'number', required: true },
  title: s(200, true),
  pollingOpensAt: s(40),
  pollingClosesAt: s(40),
  nominationsCloseAt: s(40),
};
const electionSample = {
  electionId: 1,
  title: 'Managing committee election 2027',
  pollingOpensAt: '10 Jan 2027, 9:00 am',
  pollingClosesAt: '10 Jan 2027, 6:00 pm',
  nominationsCloseAt: '28 Dec 2026, 6:00 pm',
};
const actionVars: VariablesSchema = {
  actionItemId: { type: 'number', required: true },
  title: s(250, true),
  dueDate: s(20, true),
  meetingNo: s(30),
  ownerName: s(120),
};
const actionSample = {
  actionItemId: 1,
  title: 'Get three quotes for painting',
  dueDate: '21 Dec 2026',
  meetingNo: 'MTG/2026-27/0004',
  ownerName: 'A. Shah',
};
const minutesVars: VariablesSchema = {
  meetingId: { type: 'number', required: true },
  meetingNo: s(30),
  title: s(200, true),
  dueBy: s(20),
  comment: s(1000),
};
const minutesSample = {
  meetingId: 1,
  meetingNo: 'MTG/2026-27/0004',
  title: 'Managing committee meeting',
  dueBy: '20 Jan 2027',
  comment: 'Add the treasurer report',
};
const T: DeliveryClass = 'TRANSACTIONAL';
const S: DeliveryClass = 'STANDARD';

export const GOVERNANCE_TEMPLATES: TemplateDefinition[] = [
  def(
    NOTIFY.meetingNotice,
    T,
    ['IN_APP', 'PUSH', 'EMAIL'],
    meetingVars,
    meetingSample,
    {
      title: 'Meeting notice: {{title}}',
      body: '{{title}} is on {{startsAt}} at {{venue}}. Open the app for the agenda and to reply.',
      push: '{{title}} on {{startsAt}}',
    },
    {
      title: 'बैठक सूचना: {{title}}',
      body: '{{title}} {{startsAt}} को {{venue}} में है। एजेंडा देखने और जवाब देने के लिए ऐप खोलें।',
      push: '{{title}}, {{startsAt}}',
    },
  ),
  def(
    NOTIFY.meetingCorrigendum,
    T,
    ['IN_APP', 'PUSH', 'EMAIL'],
    meetingVars,
    meetingSample,
    {
      title: 'Agenda changed: {{title}}',
      body: 'The agenda of {{title}} on {{startsAt}} has changed. Open the app to see the changes.',
    },
    {
      title: 'एजेंडा बदला: {{title}}',
      body: '{{startsAt}} की {{title}} का एजेंडा बदल गया है। बदलाव देखने के लिए ऐप खोलें।',
    },
  ),
  def(
    NOTIFY.meetingRescheduled,
    T,
    ['IN_APP', 'PUSH', 'EMAIL', 'SMS'],
    meetingVars,
    meetingSample,
    { title: 'Meeting rescheduled', body: '{{title}} is now on {{startsAt}} at {{venue}}.' },
    { title: 'बैठक का समय बदला', body: '{{title}} अब {{startsAt}} को {{venue}} में है।' },
  ),
  def(
    NOTIFY.meetingCancelled,
    T,
    ['IN_APP', 'PUSH', 'EMAIL', 'SMS'],
    meetingVars,
    meetingSample,
    { title: 'Meeting cancelled', body: '{{title}} planned for {{startsAt}} is cancelled. {{reason}}' },
    { title: 'बैठक रद्द', body: '{{startsAt}} की {{title}} रद्द कर दी गई है। {{reason}}' },
  ),
  def(
    NOTIFY.meetingReminder,
    S,
    ['IN_APP', 'PUSH'],
    meetingVars,
    meetingSample,
    { title: 'Reminder: {{title}}', body: '{{title}} starts at {{startsAt}} at {{venue}}.' },
    { title: 'याद दिलाना: {{title}}', body: '{{title}} {{startsAt}} पर {{venue}} में शुरू होगी।' },
  ),
  def(
    NOTIFY.agmDue,
    S,
    ['IN_APP', 'EMAIL'],
    { dueDate: s(20, true), daysLeft: { type: 'number', required: true }, financialYear: s(7) },
    { dueDate: '30 Sep 2027', daysLeft: 30, financialYear: '2026-27' },
    {
      title: 'AGM due in {{daysLeft}} days',
      body: 'The annual general meeting for {{financialYear}} must be held by {{dueDate}}. Schedule it and issue the notice in time.',
    },
    {
      title: '{{daysLeft}} दिनों में वार्षिक आम सभा',
      body: '{{financialYear}} की वार्षिक आम सभा {{dueDate}} तक होनी चाहिए। समय पर तय करके सूचना जारी करें।',
    },
  ),
  def(
    NOTIFY.proxyDecision,
    T,
    ['IN_APP', 'PUSH'],
    {
      kind: s(10, true),
      refId: { type: 'number', required: true },
      title: s(200, true),
      decision: s(10, true),
      reason: s(300),
    },
    { kind: 'MEETING', refId: 1, title: 'Annual general meeting', decision: 'VERIFIED', reason: '' },
    { title: 'Proxy {{decision}}', body: 'The proxy for {{title}} is {{decision}}. {{reason}}' },
    { title: 'प्रॉक्सी {{decision}}', body: '{{title}} के लिए प्रॉक्सी {{decision}} है। {{reason}}' },
  ),
  def(
    NOTIFY.minutesReminder,
    S,
    ['IN_APP'],
    minutesVars,
    minutesSample,
    {
      title: 'Minutes pending: {{title}}',
      body: 'The minutes of {{title}} ({{meetingNo}}) must be approved by {{dueBy}}.',
    },
    {
      title: 'कार्यवृत्त बाकी: {{title}}',
      body: '{{title}} ({{meetingNo}}) का कार्यवृत्त {{dueBy}} तक स्वीकृत होना चाहिए।',
    },
  ),
  def(
    NOTIFY.minutesApproved,
    S,
    ['IN_APP', 'EMAIL'],
    minutesVars,
    minutesSample,
    {
      title: 'Minutes approved: {{title}}',
      body: 'The minutes of {{title}} ({{meetingNo}}) are approved. Open the app to read them.',
    },
    {
      title: 'कार्यवृत्त स्वीकृत: {{title}}',
      body: '{{title}} ({{meetingNo}}) का कार्यवृत्त स्वीकृत हो गया है। पढ़ने के लिए ऐप खोलें।',
    },
  ),
  def(
    NOTIFY.minutesReturned,
    S,
    ['IN_APP'],
    minutesVars,
    minutesSample,
    {
      title: 'Minutes returned: {{title}}',
      body: 'The minutes of {{title}} were returned for changes. {{comment}}',
    },
    {
      title: 'कार्यवृत्त लौटाया गया: {{title}}',
      body: '{{title}} का कार्यवृत्त बदलाव के लिए लौटाया गया है। {{comment}}',
    },
  ),
  def(
    NOTIFY.actionItemAssigned,
    S,
    ['IN_APP', 'PUSH'],
    actionVars,
    actionSample,
    { title: 'New action item', body: '{{title}} is assigned to you, due {{dueDate}}.' },
    { title: 'नया कार्य', body: '{{title}} आपको सौंपा गया है, अंतिम तिथि {{dueDate}}।' },
  ),
  def(
    NOTIFY.actionItemDue,
    S,
    ['IN_APP', 'PUSH'],
    actionVars,
    actionSample,
    { title: 'Action item due soon', body: '{{title}} is due on {{dueDate}}.' },
    { title: 'कार्य की अंतिम तिथि पास', body: '{{title}} की अंतिम तिथि {{dueDate}} है।' },
  ),
  def(
    NOTIFY.actionItemOverdue,
    S,
    ['IN_APP', 'PUSH'],
    actionVars,
    actionSample,
    { title: 'Action item overdue', body: '{{title}} was due on {{dueDate}} and is still open.' },
    { title: 'कार्य की तिथि निकल गई', body: '{{title}} की अंतिम तिथि {{dueDate}} थी और यह अभी भी बाकी है।' },
  ),
  def(
    NOTIFY.actionItemEscalated,
    S,
    ['IN_APP', 'PUSH'],
    actionVars,
    actionSample,
    {
      title: 'Action item escalated',
      body: '{{title}} of {{ownerName}} was due on {{dueDate}} and is still open.',
    },
    {
      title: 'कार्य आगे भेजा गया',
      body: '{{ownerName}} का {{title}} {{dueDate}} तक होना था और अभी भी बाकी है।',
    },
  ),
  def(
    NOTIFY.pollPublished,
    T,
    ['IN_APP', 'PUSH', 'WHATSAPP'],
    pollVars,
    pollSample,
    { title: 'New poll: {{title}}', body: 'A poll is open for you: {{title}}. It closes on {{closesAt}}.' },
    {
      title: 'नया मतदान: {{title}}',
      body: 'आपके लिए मतदान खुला है: {{title}}। यह {{closesAt}} को बंद होगा।',
    },
  ),
  def(
    NOTIFY.pollClosingSoon,
    S,
    ['IN_APP', 'PUSH'],
    pollVars,
    pollSample,
    { title: 'Poll closes soon', body: '{{title}} closes on {{closesAt}}. You have not voted yet.' },
    {
      title: 'मतदान जल्द बंद होगा',
      body: '{{title}} {{closesAt}} को बंद होगा। आपने अभी तक मत नहीं दिया है।',
    },
  ),
  def(
    NOTIFY.pollResults,
    S,
    ['IN_APP'],
    pollVars,
    pollSample,
    {
      title: 'Poll result: {{title}}',
      body: 'The result of {{title}} is published. Open the app to see it.',
    },
    { title: 'मतदान परिणाम: {{title}}', body: '{{title}} का परिणाम प्रकाशित हुआ है। देखने के लिए ऐप खोलें।' },
  ),
  def(
    NOTIFY.electionAnnounced,
    T,
    ['IN_APP', 'PUSH', 'EMAIL', 'WHATSAPP'],
    electionVars,
    electionSample,
    {
      title: 'Election announced: {{title}}',
      body: 'Nominations close on {{nominationsCloseAt}}. Voting is from {{pollingOpensAt}} to {{pollingClosesAt}}.',
    },
    {
      title: 'चुनाव घोषित: {{title}}',
      body: 'नामांकन {{nominationsCloseAt}} को बंद होंगे। मतदान {{pollingOpensAt}} से {{pollingClosesAt}} तक है।',
    },
  ),
  def(
    NOTIFY.nominationConsentRequest,
    T,
    ['IN_APP', 'PUSH'],
    {
      ...electionVars,
      candidateId: { type: 'number', required: true },
      candidateName: s(200, true),
      role: s(10, true),
    },
    { ...electionSample, candidateId: 1, candidateName: 'A. Shah', role: 'PROPOSER' },
    {
      title: 'Your consent is needed',
      body: '{{candidateName}} named you as {{role}} for {{title}}. Open the app to consent or decline.',
    },
    {
      title: 'आपकी सहमति चाहिए',
      body: '{{candidateName}} ने {{title}} के लिए आपको {{role}} बनाया है। सहमति देने या मना करने के लिए ऐप खोलें।',
    },
  ),
  def(
    NOTIFY.nominationDecision,
    T,
    ['IN_APP', 'PUSH'],
    {
      ...electionVars,
      candidateId: { type: 'number', required: true },
      candidateName: s(200),
      decision: s(10, true),
      reason: s(500),
    },
    { ...electionSample, candidateId: 1, candidateName: 'A. Shah', decision: 'accepted', reason: '' },
    { title: 'Nomination {{decision}}', body: 'Your nomination for {{title}} is {{decision}}. {{reason}}' },
    { title: 'नामांकन {{decision}}', body: '{{title}} के लिए आपका नामांकन {{decision}} है। {{reason}}' },
  ),
  def(
    NOTIFY.pollingOpen,
    T,
    ['IN_APP', 'PUSH', 'SMS'],
    electionVars,
    electionSample,
    { title: 'Voting is open: {{title}}', body: 'Cast your vote by {{pollingClosesAt}}.' },
    { title: 'मतदान शुरू: {{title}}', body: '{{pollingClosesAt}} तक अपना मत दें।' },
  ),
  def(
    NOTIFY.pollingClosingSoon,
    T,
    ['IN_APP', 'PUSH', 'SMS'],
    electionVars,
    electionSample,
    {
      title: 'Voting closes soon: {{title}}',
      body: 'Voting closes on {{pollingClosesAt}}. You have not voted yet.',
    },
    {
      title: 'मतदान जल्द बंद: {{title}}',
      body: 'मतदान {{pollingClosesAt}} को बंद होगा। आपने अभी तक मत नहीं दिया है।',
    },
  ),
  def(
    NOTIFY.electionResults,
    T,
    ['IN_APP', 'PUSH', 'EMAIL'],
    electionVars,
    electionSample,
    {
      title: 'Election result: {{title}}',
      body: 'The result of {{title}} is declared. Open the app to see the new committee.',
    },
    {
      title: 'चुनाव परिणाम: {{title}}',
      body: '{{title}} का परिणाम घोषित हुआ है। नई समिति देखने के लिए ऐप खोलें।',
    },
  ),
  def(
    NOTIFY.integrityAlert,
    'SECURITY',
    ['IN_APP', 'EMAIL'],
    { kind: s(10, true), refId: { type: 'number', required: true }, title: s(200, true), checkedAt: s(40) },
    { kind: 'POLL', refId: 1, title: 'Repaint the building in 2027?', checkedAt: '08 Dec 2026, 02:10' },
    {
      title: 'Vote integrity alert: {{title}}',
      body: 'The nightly check found a difference in the stored result of {{title}} ({{kind}}). Review it now.',
    },
    {
      title: 'मत अखंडता चेतावनी: {{title}}',
      body: 'रात की जाँच में {{title}} ({{kind}}) के संग्रहीत परिणाम में अंतर मिला है। अभी देखें।',
    },
  ),
];

let registered = false;
/** Idempotent: registers the definitions once per process (replaces the module 16 future-registry metadata of the same keys). */
export function registerGovernanceTemplates(): void {
  if (registered) return;
  registerTemplates(MODULE_NO, GOVERNANCE_TEMPLATES);
  registered = true;
}
registerGovernanceTemplates();
