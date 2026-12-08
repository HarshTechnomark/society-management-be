import { registerTemplates, type TemplateDefinition } from '../communication/communication.public';
import type { Channel, DeliveryClass } from '../communication/communication.constants';
import type { VariablesSchema } from '../communication/communication.types';
import { MODULE_NO, NOTIFY } from './documents.constants';

/**
 * Section 10: the 30 module 23 templates (README D9), registered in module 16's registry (module key `23`), category GOVERNANCE, the delivery
 * classes and channels of section 10. English and Hindi texts. Deep link: every template's link is the `link` variable (README 3.7). Texts
 * never hold the reporter of a violation, other flats' dues, nominee data or certificate `details` (BR-23-45, BR-23-60).
 */
type TemplateKey = (typeof NOTIFY)[keyof typeof NOTIFY];
const s = (maxLength = 120, required = false) => ({ type: 'string' as const, required, maxLength });
const n = (required = false) => ({ type: 'number' as const, required });
const link = s(200, true);

interface Texts {
  title: string;
  body: string;
  push?: string;
}
function def(
  key: TemplateKey,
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
    sample: { ...sample, link: '/me/certificates/1' },
    countsTowardLimit: deliveryClass === 'STANDARD',
    sendWhenClosed: false,
    deepLink: '{{link}}',
    text: { 'en-IN': texts(en), 'hi-IN': texts(hi) },
  };
}

const certVars: VariablesSchema = {
  requestId: n(true),
  typeLabel: s(80, true),
  unitLabel: s(30, true),
  certificateNo: s(40),
  feeText: s(30),
  dueDate: s(20),
  reason: s(300),
};
const certSample = {
  requestId: 1,
  typeLabel: 'No Dues Certificate',
  unitLabel: 'A-1203',
  certificateNo: 'CRT/2026-27/000012',
  feeText: '₹200',
  dueDate: '14 Dec 2026',
  reason: 'Dues are pending',
};
const docVars: VariablesSchema = {
  documentId: n(true),
  title: s(200, true),
  validUntil: s(20),
  daysLeft: n(),
};
const docSample = {
  documentId: 1,
  title: 'Building insurance policy 2026-27',
  validUntil: '31 Mar 2027',
  daysLeft: 30,
};
const quotaVars: VariablesSchema = { percent: n(true), usedText: s(30), limitText: s(30) };
const quotaSample = { percent: 82, usedText: '8.2 GB', limitText: '10 GB' };
const packVars: VariablesSchema = { packId: n(true), kind: s(20, true) };
const exportVars: VariablesSchema = { exportId: n(true), register: s(20, true), format: s(10, true) };
const memberVars: VariablesSchema = {
  unitLabel: s(30, true),
  admissionDate: s(20),
  entryId: n(),
  shareCertificateId: n(),
};
const memberSample = { unitLabel: 'A-1203', admissionDate: '05 Dec 2026', entryId: 1, shareCertificateId: 1 };
const ruleVars: VariablesSchema = { ruleKey: s(40, true), title: s(150, true), effectiveFrom: s(20) };
const ruleSample = { ruleKey: 'NOISE', title: 'Quiet hours', effectiveFrom: '15 Dec 2026' };
const violationVars: VariablesSchema = {
  violationId: n(true),
  ruleTitle: s(150, true),
  unitLabel: s(30, true),
  responseDueOn: s(20),
  hearingAt: s(40),
  fineText: s(30),
  invoiceNo: s(40),
  outcome: s(20),
  offenceNo: n(),
};
const violationSample = {
  violationId: 1,
  ruleTitle: 'Quiet hours',
  unitLabel: 'A-1203',
  responseDueOn: '14 Dec 2026',
  hearingAt: '18 Dec 2026, 19:00',
  fineText: '₹1,000',
  invoiceNo: 'INV/2026-27/000120',
  outcome: 'REJECTED',
  offenceNo: 3,
};
const complianceVars: VariablesSchema = {
  occurrenceId: n(true),
  itemTitle: s(150, true),
  periodLabel: s(40),
  dueDate: s(20, true),
  daysLeft: n(),
  level: n(),
};
const complianceSample = {
  occurrenceId: 1,
  itemTitle: 'Fire NOC renewal',
  periodLabel: 'FY 2026-27',
  dueDate: '31 Dec 2026',
  daysLeft: 7,
  level: 1,
};
const T: DeliveryClass = 'TRANSACTIONAL';
const S: DeliveryClass = 'STANDARD';
const IA: Channel[] = ['IN_APP'];

export const DOCUMENTS_TEMPLATES: TemplateDefinition[] = [
  // ---------------------------------------------------------------- certificates
  def(
    NOTIFY.certificateFeeDue,
    T,
    ['IN_APP', 'PUSH', 'SMS'],
    certVars,
    certSample,
    {
      title: 'Pay the fee for your {{typeLabel}}',
      body: 'Your request for flat {{unitLabel}} needs a fee of {{feeText}} by {{dueDate}}. Pay in the app to continue.',
      push: 'Fee {{feeText}} due by {{dueDate}}',
    },
    {
      title: '{{typeLabel}} का शुल्क भरें',
      body: 'फ्लैट {{unitLabel}} के आपके अनुरोध का शुल्क {{feeText}} {{dueDate}} तक भरना है। आगे बढ़ने के लिए ऐप में भुगतान करें।',
      push: 'शुल्क {{feeText}}, {{dueDate}} तक',
    },
  ),
  def(
    NOTIFY.certificatePendingApproval,
    S,
    IA,
    certVars,
    certSample,
    {
      title: 'Certificate waiting for approval',
      body: '{{typeLabel}} for flat {{unitLabel}} is waiting for your approval.',
    },
    {
      title: 'प्रमाणपत्र स्वीकृति हेतु',
      body: 'फ्लैट {{unitLabel}} का {{typeLabel}} आपकी स्वीकृति की प्रतीक्षा में है।',
    },
  ),
  def(
    NOTIFY.certificateIssued,
    T,
    ['IN_APP', 'PUSH', 'EMAIL'],
    certVars,
    certSample,
    {
      title: 'Your {{typeLabel}} is ready',
      body: 'Certificate {{certificateNo}} for flat {{unitLabel}} is issued. Download it from the app.',
      push: '{{certificateNo}} is ready to download',
    },
    {
      title: 'आपका {{typeLabel}} तैयार है',
      body: 'फ्लैट {{unitLabel}} का प्रमाणपत्र {{certificateNo}} जारी हो गया है। ऐप से डाउनलोड करें।',
      push: '{{certificateNo}} डाउनलोड के लिए तैयार',
    },
  ),
  def(
    NOTIFY.certificateRejected,
    T,
    ['IN_APP', 'PUSH'],
    certVars,
    certSample,
    {
      title: '{{typeLabel}} request not approved',
      body: 'Your request for flat {{unitLabel}} was not approved. {{reason}}',
    },
    {
      title: '{{typeLabel}} अनुरोध स्वीकृत नहीं',
      body: 'फ्लैट {{unitLabel}} का आपका अनुरोध स्वीकृत नहीं हुआ। {{reason}}',
    },
  ),
  def(
    NOTIFY.certificateRevoked,
    T,
    ['IN_APP', 'PUSH', 'SMS'],
    certVars,
    certSample,
    {
      title: 'Certificate {{certificateNo}} revoked',
      body: 'The {{typeLabel}} for flat {{unitLabel}} was revoked by the society. {{reason}}',
      push: '{{typeLabel}} for {{unitLabel}} revoked',
    },
    {
      title: 'प्रमाणपत्र {{certificateNo}} रद्द',
      body: 'फ्लैट {{unitLabel}} का {{typeLabel}} सोसायटी ने रद्द कर दिया है। {{reason}}',
      push: '{{unitLabel}} का {{typeLabel}} रद्द',
    },
  ),
  def(
    NOTIFY.certificateExpired,
    T,
    IA,
    certVars,
    certSample,
    {
      title: '{{typeLabel}} request expired',
      body: 'The fee for your request for flat {{unitLabel}} was not paid in time. Raise a new request when ready.',
    },
    {
      title: '{{typeLabel}} अनुरोध समाप्त',
      body: 'फ्लैट {{unitLabel}} के अनुरोध का शुल्क समय पर नहीं भरा गया। तैयार होने पर नया अनुरोध करें।',
    },
  ),
  def(
    NOTIFY.certificatePdfFailed,
    S,
    IA,
    certVars,
    certSample,
    {
      title: 'Certificate PDF failed',
      body: 'The PDF of {{typeLabel}} for flat {{unitLabel}} could not be created. Try again from the request.',
    },
    {
      title: 'प्रमाणपत्र PDF नहीं बना',
      body: 'फ्लैट {{unitLabel}} के {{typeLabel}} का PDF नहीं बन सका। अनुरोध से फिर कोशिश करें।',
    },
  ),
  // ---------------------------------------------------------------- library
  def(
    NOTIFY.documentExpiring,
    S,
    ['IN_APP', 'EMAIL'],
    docVars,
    docSample,
    {
      title: '{{title}} expires soon',
      body: '{{title}} is valid until {{validUntil}} ({{daysLeft}} days left). Upload the renewal.',
    },
    {
      title: '{{title}} जल्द समाप्त',
      body: '{{title}} {{validUntil}} तक मान्य है ({{daysLeft}} दिन बाकी)। नवीनीकरण अपलोड करें।',
    },
  ),
  def(
    NOTIFY.documentExpired,
    S,
    ['IN_APP', 'EMAIL'],
    docVars,
    docSample,
    {
      title: '{{title}} has expired',
      body: '{{title}} was valid until {{validUntil}}. Upload the renewed document.',
    },
    {
      title: '{{title}} समाप्त',
      body: '{{title}} {{validUntil}} तक मान्य था। नवीनीकृत दस्तावेज़ अपलोड करें।',
    },
  ),
  def(
    NOTIFY.quotaWarning,
    S,
    ['IN_APP', 'EMAIL'],
    quotaVars,
    quotaSample,
    {
      title: 'Document storage {{percent}}% used',
      body: 'The society uses {{usedText}} of {{limitText}}. Archive old files or upgrade the plan.',
    },
    {
      title: 'दस्तावेज़ भंडारण {{percent}}% भरा',
      body: 'सोसायटी ने {{limitText}} में से {{usedText}} उपयोग किया है। पुरानी फ़ाइलें संग्रहित करें या प्लान बढ़ाएँ।',
    },
  ),
  def(
    NOTIFY.packReady,
    S,
    IA,
    packVars,
    { packId: 1, kind: 'handover' },
    { title: 'Document pack ready', body: 'Your {{kind}} pack is ready to download for 7 days.' },
    { title: 'दस्तावेज़ पैक तैयार', body: 'आपका {{kind}} पैक 7 दिनों तक डाउनलोड के लिए तैयार है।' },
  ),
  // ---------------------------------------------------------------- registers
  def(
    NOTIFY.registerExportReady,
    S,
    IA,
    exportVars,
    { exportId: 1, register: 'MEMBERS', format: 'PDF' },
    { title: 'Register export ready', body: 'The {{register}} register ({{format}}) is ready to download.' },
    { title: 'रजिस्टर निर्यात तैयार', body: '{{register}} रजिस्टर ({{format}}) डाउनलोड के लिए तैयार है।' },
  ),
  def(
    NOTIFY.memberAdmitted,
    T,
    ['IN_APP', 'PUSH'],
    memberVars,
    memberSample,
    {
      title: 'Welcome as a member',
      body: 'You are entered in the register of members for flat {{unitLabel}} from {{admissionDate}}.',
    },
    {
      title: 'सदस्य के रूप में स्वागत',
      body: 'आप फ्लैट {{unitLabel}} के लिए {{admissionDate}} से सदस्य रजिस्टर में दर्ज हैं।',
    },
  ),
  def(
    NOTIFY.transferPendingCertificate,
    S,
    IA,
    memberVars,
    memberSample,
    {
      title: 'Share certificate draft after transfer',
      body: 'Flat {{unitLabel}} changed owners. Review and submit the share certificate draft.',
    },
    {
      title: 'हस्तांतरण के बाद शेयर प्रमाणपत्र प्रारूप',
      body: 'फ्लैट {{unitLabel}} के मालिक बदले हैं। शेयर प्रमाणपत्र का प्रारूप देखकर भेजें।',
    },
  ),
  def(
    NOTIFY.nominationReview,
    S,
    IA,
    memberVars,
    memberSample,
    {
      title: 'Nomination to review',
      body: 'A member of flat {{unitLabel}} has ceased and had a nomination on record. Review it.',
    },
    {
      title: 'नामांकन की समीक्षा',
      body: 'फ्लैट {{unitLabel}} के एक सदस्य की सदस्यता समाप्त हुई है और उनका नामांकन दर्ज था। इसकी समीक्षा करें।',
    },
  ),
  // ---------------------------------------------------------------- rule book and violations
  def(
    NOTIFY.rulePublished,
    S,
    ['IN_APP', 'PUSH'],
    ruleVars,
    ruleSample,
    {
      title: 'New society rule: {{title}}',
      body: '{{title}} applies from {{effectiveFrom}}. Read and acknowledge it in the app.',
    },
    {
      title: 'नया सोसायटी नियम: {{title}}',
      body: '{{title}} {{effectiveFrom}} से लागू है। ऐप में पढ़ें और स्वीकार करें।',
    },
  ),
  def(
    NOTIFY.showCauseNotice,
    T,
    ['IN_APP', 'PUSH', 'SMS'],
    violationVars,
    violationSample,
    {
      title: 'Show-cause notice: {{ruleTitle}}',
      body: 'Flat {{unitLabel}} has a notice about {{ruleTitle}}. Reply by {{responseDueOn}} in the app.',
      push: 'Reply by {{responseDueOn}}',
    },
    {
      title: 'कारण बताओ सूचना: {{ruleTitle}}',
      body: 'फ्लैट {{unitLabel}} को {{ruleTitle}} के बारे में सूचना मिली है। {{responseDueOn}} तक ऐप में जवाब दें।',
      push: '{{responseDueOn}} तक जवाब दें',
    },
  ),
  def(
    NOTIFY.hearingScheduled,
    T,
    ['IN_APP', 'PUSH', 'SMS'],
    violationVars,
    violationSample,
    {
      title: 'Hearing on {{hearingAt}}',
      body: 'The committee will hear the {{ruleTitle}} matter of flat {{unitLabel}} on {{hearingAt}}.',
    },
    {
      title: 'सुनवाई {{hearingAt}} को',
      body: 'समिति फ्लैट {{unitLabel}} के {{ruleTitle}} मामले की सुनवाई {{hearingAt}} को करेगी।',
    },
  ),
  def(
    NOTIFY.responseReceived,
    S,
    IA,
    violationVars,
    violationSample,
    { title: 'Response received', body: 'Flat {{unitLabel}} replied to the {{ruleTitle}} notice.' },
    { title: 'जवाब मिला', body: 'फ्लैट {{unitLabel}} ने {{ruleTitle}} सूचना का जवाब दिया है।' },
  ),
  def(
    NOTIFY.responseOverdue,
    S,
    IA,
    violationVars,
    violationSample,
    {
      title: 'No response to notice',
      body: 'Flat {{unitLabel}} did not reply to the {{ruleTitle}} notice by {{responseDueOn}}.',
    },
    {
      title: 'सूचना का जवाब नहीं',
      body: 'फ्लैट {{unitLabel}} ने {{responseDueOn}} तक {{ruleTitle}} सूचना का जवाब नहीं दिया।',
    },
  ),
  def(
    NOTIFY.warningIssued,
    T,
    ['IN_APP', 'PUSH'],
    violationVars,
    violationSample,
    {
      title: 'Warning: {{ruleTitle}}',
      body: 'The committee issued a warning to flat {{unitLabel}} under {{ruleTitle}}.',
    },
    {
      title: 'चेतावनी: {{ruleTitle}}',
      body: 'समिति ने {{ruleTitle}} के तहत फ्लैट {{unitLabel}} को चेतावनी दी है।',
    },
  ),
  def(
    NOTIFY.fineLevied,
    T,
    ['IN_APP', 'PUSH', 'SMS'],
    violationVars,
    violationSample,
    {
      title: 'Fine of {{fineText}}: {{ruleTitle}}',
      body: 'Flat {{unitLabel}} was fined {{fineText}} under {{ruleTitle}}. Invoice {{invoiceNo}} is in the app.',
      push: 'Fine {{fineText}}, invoice {{invoiceNo}}',
    },
    {
      title: '{{fineText}} जुर्माना: {{ruleTitle}}',
      body: 'फ्लैट {{unitLabel}} पर {{ruleTitle}} के तहत {{fineText}} जुर्माना लगा है। बिल {{invoiceNo}} ऐप में है।',
      push: 'जुर्माना {{fineText}}, बिल {{invoiceNo}}',
    },
  ),
  def(
    NOTIFY.appealReceived,
    S,
    IA,
    violationVars,
    violationSample,
    { title: 'Appeal received', body: 'Flat {{unitLabel}} appealed the {{ruleTitle}} decision.' },
    { title: 'अपील मिली', body: 'फ्लैट {{unitLabel}} ने {{ruleTitle}} निर्णय के विरुद्ध अपील की है।' },
  ),
  def(
    NOTIFY.appealDecided,
    T,
    ['IN_APP', 'PUSH'],
    violationVars,
    violationSample,
    { title: 'Appeal decided', body: 'The appeal of flat {{unitLabel}} on {{ruleTitle}} was {{outcome}}.' },
    { title: 'अपील पर निर्णय', body: '{{ruleTitle}} पर फ्लैट {{unitLabel}} की अपील का निर्णय: {{outcome}}।' },
  ),
  def(
    NOTIFY.fineWaived,
    T,
    ['IN_APP', 'PUSH'],
    violationVars,
    violationSample,
    { title: 'Fine waived', body: 'The fine of flat {{unitLabel}} under {{ruleTitle}} was waived.' },
    { title: 'जुर्माना माफ़', body: '{{ruleTitle}} के तहत फ्लैट {{unitLabel}} का जुर्माना माफ़ किया गया।' },
  ),
  def(
    NOTIFY.repeatOffenderAlert,
    S,
    IA,
    violationVars,
    violationSample,
    {
      title: 'Repeat offence: {{ruleTitle}}',
      body: 'Flat {{unitLabel}} has offence number {{offenceNo}} under {{ruleTitle}}.',
    },
    {
      title: 'बार-बार उल्लंघन: {{ruleTitle}}',
      body: 'फ्लैट {{unitLabel}} का {{ruleTitle}} के तहत यह {{offenceNo}}वाँ उल्लंघन है।',
    },
  ),
  // ---------------------------------------------------------------- compliance
  def(
    NOTIFY.complianceDueSoon,
    S,
    ['IN_APP', 'EMAIL'],
    complianceVars,
    complianceSample,
    {
      title: '{{itemTitle}} due on {{dueDate}}',
      body: '{{itemTitle}} ({{periodLabel}}) is due in {{daysLeft}} days.',
    },
    {
      title: '{{itemTitle}} {{dueDate}} को देय',
      body: '{{itemTitle}} ({{periodLabel}}) {{daysLeft}} दिनों में देय है।',
    },
  ),
  def(
    NOTIFY.complianceOverdue,
    S,
    ['IN_APP', 'EMAIL', 'SMS'],
    complianceVars,
    complianceSample,
    {
      title: '{{itemTitle}} is overdue',
      body: '{{itemTitle}} ({{periodLabel}}) was due on {{dueDate}}. Complete it and upload the evidence.',
      push: 'Was due {{dueDate}}',
    },
    {
      title: '{{itemTitle}} की तारीख निकल गई',
      body: '{{itemTitle}} ({{periodLabel}}) {{dueDate}} को देय था। इसे पूरा करें और प्रमाण अपलोड करें।',
      push: '{{dueDate}} को देय था',
    },
  ),
  def(
    NOTIFY.complianceEscalated,
    S,
    ['IN_APP', 'EMAIL'],
    complianceVars,
    complianceSample,
    {
      title: 'Escalated: {{itemTitle}}',
      body: '{{itemTitle}} ({{periodLabel}}) is still open after its due date {{dueDate}}.',
    },
    {
      title: 'आगे भेजा गया: {{itemTitle}}',
      body: '{{itemTitle}} ({{periodLabel}}) देय तारीख {{dueDate}} के बाद भी बाकी है।',
    },
  ),
  def(
    NOTIFY.complianceCompleted,
    S,
    IA,
    complianceVars,
    complianceSample,
    { title: '{{itemTitle}} completed', body: '{{itemTitle}} ({{periodLabel}}) was marked complete.' },
    { title: '{{itemTitle}} पूरा', body: '{{itemTitle}} ({{periodLabel}}) पूरा चिह्नित किया गया।' },
  ),
];

let registered = false;
/** Idempotent: registers the definitions once per process (replaces the module 16 future-registry metadata of the same keys). */
export function registerDocumentsTemplates(): void {
  if (registered) return;
  registerTemplates(MODULE_NO, DOCUMENTS_TEMPLATES);
  registered = true;
}
registerDocumentsTemplates();
