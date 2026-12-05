import { registerTemplates, type TemplateDefinition } from '../communication/communication.public';
import type { Channel, DeliveryClass, TemplateCategory } from '../communication/communication.constants';
import type { ChannelTexts, VariablesSchema } from '../communication/communication.types';

/**
 * Section 10: the 25 `staff.*` templates, registered in module 16's registry (module key `20`) when this file is imported (`staff.public.ts`
 * imports it). They replace the metadata-only entries of `communication.registry.future.ts` (same keys, category `VISITORS`, same default
 * channels). English and Hindi texts; Marathi and Gujarati fall back to English until translated.
 * Deviation: `staff.help_entered`, `staff.help_exited` and `staff.blacklisted_entry_attempt` are delivery class `SAFETY` (the future registry
 * says STANDARD) so they still go out while the society is SUSPENDED (section 10 / 17; module 16 BR-16-20 sends only OTP, SAFETY, SECURITY and
 * TRANSACTIONAL then). Data never carries phones, passcodes, QR codes, documents or the labels of other flats (section 9.3, 13).
 */
const MODULE_NO = '20';

const s = (maxLength = 120, required = false) => ({ type: 'string' as const, required, maxLength });
const num = (required = false) => ({ type: 'number' as const, required });
const date = () => ({ type: 'date' as const, required: false });

/** The 25 template keys of section 10 (same order as the spec table). */
export const STAFF_TEMPLATE_KEYS = [
  'staff.help_entered',
  'staff.help_exited',
  'staff.help_absent',
  'staff.help_absence_intimated',
  'staff.help_pending_approval',
  'staff.help_approved',
  'staff.help_rejected',
  'staff.help_link_ended',
  'staff.help_blocked',
  'staff.help_credential_changed',
  'staff.blacklisted_entry_attempt',
  'staff.credential_probe',
  'staff.verification_expiring',
  'staff.verification_expired',
  'staff.verification_submitted',
  'staff.verification_rejected',
  'staff.roster_published',
  'staff.shift_changed',
  'staff.staff_absent',
  'staff.leave_requested',
  'staff.leave_decided',
  'staff.agency_staff_suspended',
  'staff.review_pending_moderation',
  'staff.review_hidden',
  'staff.attendance_export_ready',
] as const;
export type StaffTemplateKey = (typeof STAFF_TEMPLATE_KEYS)[number];

function def(
  key: StaffTemplateKey,
  defaultChannels: Channel[],
  variables: VariablesSchema,
  sample: Record<string, unknown>,
  en: ChannelTexts,
  hi: ChannelTexts,
  o: { deliveryClass?: DeliveryClass; deepLink?: string; category?: TemplateCategory } = {},
): TemplateDefinition {
  const deliveryClass = o.deliveryClass ?? 'STANDARD';
  const allowed = new Set<Channel>([...defaultChannels, 'IN_APP']);
  if (deliveryClass === 'SAFETY' || deliveryClass === 'TRANSACTIONAL') allowed.add('SMS');
  return {
    key,
    scope: 'SOCIETY',
    category: o.category ?? 'VISITORS',
    deliveryClass,
    defaultChannels,
    allowedChannels: [...allowed],
    variables,
    sample,
    countsTowardLimit: deliveryClass !== 'SAFETY',
    sendWhenClosed: false,
    deepLink: o.deepLink ?? '/me/daily-help',
    text: { 'en-IN': en, 'hi-IN': hi },
  };
}

const helpName = s(120, true);
const verVars: VariablesSchema = {
  personName: s(120, true),
  verificationType: s(20, true),
  expiresOn: date(),
  days: num(),
};
const verSample = {
  personName: 'Sunita Pawar',
  verificationType: 'POLICE',
  expiresOn: '2026-11-30',
  days: 7,
};

/**
 * `staff.help_entered` text variables for BR-20-31 `recordedLate` (module 16 has no boolean variables or sections): pass
 * `...recordedLateVars(isOfflineCaptureOlderThan30Min)`.
 */
export function recordedLateVars(late: boolean): { recordedLate: string; recordedLateHi: string } {
  return late
    ? { recordedLate: ' Recorded late by the gate.', recordedLateHi: ' गेट ने देर से दर्ज किया।' }
    : { recordedLate: '', recordedLateHi: '' };
}

export const STAFF_TEMPLATES: TemplateDefinition[] = [
  def(
    'staff.help_entered',
    ['IN_APP', 'PUSH'],
    { helpName, helpType: s(30), time: s(10, true), recordedLate: s(80), recordedLateHi: s(80) },
    { helpName: 'Sunita', helpType: 'Cook', time: '08:02', ...recordedLateVars(true) },
    {
      inAppTitle: '{{helpName}} entered',
      inAppBody: '{{helpName}} ({{helpType}}) entered at {{time}}.{{recordedLate}}',
      pushTitle: 'Daily help entered',
      pushBody: '{{helpName}} ({{helpType}}) entered at {{time}}',
    },
    {
      inAppTitle: '{{helpName}} आ गईं',
      inAppBody: '{{helpName}} ({{helpType}}) {{time}} बजे आईं।{{recordedLateHi}}',
      pushTitle: 'घरेलू सहायक आए',
      pushBody: '{{helpName}} ({{helpType}}) {{time}} बजे आईं',
    },
    { deliveryClass: 'SAFETY' },
  ),
  def(
    'staff.help_exited',
    ['IN_APP', 'PUSH'],
    { helpName, time: s(10, true) },
    { helpName: 'Sunita', time: '09:41' },
    {
      inAppTitle: '{{helpName}} left',
      inAppBody: '{{helpName}} left the society at {{time}}.',
      pushTitle: 'Daily help left',
      pushBody: '{{helpName}} left at {{time}}',
    },
    {
      inAppTitle: '{{helpName}} चली गईं',
      inAppBody: '{{helpName}} {{time}} बजे सोसाइटी से चली गईं।',
      pushTitle: 'घरेलू सहायक गए',
      pushBody: '{{helpName}} {{time}} बजे चली गईं',
    },
    { deliveryClass: 'SAFETY' },
  ),
  def(
    'staff.help_absent',
    ['IN_APP', 'PUSH'],
    { helpName, slotFrom: s(10, true) },
    { helpName: 'Sunita', slotFrom: '07:30' },
    {
      inAppTitle: '{{helpName}} has not come yet',
      inAppBody: '{{helpName}} was due at {{slotFrom}} and has not entered the society yet.',
      pushTitle: 'Daily help not here yet',
      pushBody: '{{helpName}} was due at {{slotFrom}}',
    },
    {
      inAppTitle: '{{helpName}} अभी तक नहीं आईं',
      inAppBody: '{{helpName}} को {{slotFrom}} बजे आना था, अभी तक सोसाइटी में नहीं आईं।',
      pushTitle: 'घरेलू सहायक अभी नहीं आए',
      pushBody: '{{helpName}} को {{slotFrom}} बजे आना था',
    },
  ),
  def(
    'staff.help_absence_intimated',
    ['IN_APP', 'PUSH'],
    { helpName, fromDate: date(), toDate: date() },
    { helpName: 'Sunita', fromDate: '2026-11-05', toDate: '2026-11-07' },
    {
      inAppTitle: '{{helpName}} will be away',
      inAppBody: '{{helpName}} will not come from {{fromDate}} to {{toDate}}.',
      pushTitle: 'Daily help away',
      pushBody: '{{helpName}} away {{fromDate}} to {{toDate}}',
    },
    {
      inAppTitle: '{{helpName}} छुट्टी पर रहेंगी',
      inAppBody: '{{helpName}} {{fromDate}} से {{toDate}} तक नहीं आएंगी।',
      pushTitle: 'घरेलू सहायक छुट्टी पर',
      pushBody: '{{helpName}} {{fromDate}} से {{toDate}} तक छुट्टी पर',
    },
  ),
  def(
    'staff.help_pending_approval',
    ['IN_APP', 'PUSH'],
    { helpName, helpType: s(30), unitLabel: s(30) },
    { helpName: 'Sunita Pawar', helpType: 'Cook', unitLabel: 'A-1203' },
    {
      inAppTitle: 'New domestic help to approve',
      inAppBody: '{{unitLabel}} added {{helpName}} ({{helpType}}). Approve or reject.',
      pushTitle: 'Domestic help approval',
      pushBody: '{{helpName}} ({{helpType}}) added by {{unitLabel}}',
    },
    {
      inAppTitle: 'नए घरेलू सहायक की मंज़ूरी',
      inAppBody: '{{unitLabel}} ने {{helpName}} ({{helpType}}) को जोड़ा। मंज़ूर या अस्वीकार करें।',
      pushTitle: 'घरेलू सहायक मंज़ूरी',
      pushBody: '{{unitLabel}} ने {{helpName}} ({{helpType}}) को जोड़ा',
    },
    { deepLink: '/staff?tab=help&status=PENDING_APPROVAL' },
  ),
  def(
    'staff.help_approved',
    ['IN_APP', 'PUSH'],
    { helpName },
    { helpName: 'Sunita Pawar' },
    {
      inAppTitle: '{{helpName}} approved',
      inAppBody: 'The society approved {{helpName}}. The gate will now let her in.',
      pushTitle: 'Domestic help approved',
      pushBody: '{{helpName}} can now enter the society',
    },
    {
      inAppTitle: '{{helpName}} मंज़ूर',
      inAppBody: 'सोसाइटी ने {{helpName}} को मंज़ूरी दी। अब गेट पर प्रवेश मिलेगा।',
      pushTitle: 'घरेलू सहायक मंज़ूर',
      pushBody: '{{helpName}} अब सोसाइटी में आ सकती हैं',
    },
  ),
  def(
    'staff.help_rejected',
    ['IN_APP', 'PUSH'],
    { helpName, reason: s(300) },
    { helpName: 'Sunita Pawar', reason: 'Please submit police verification first' },
    {
      inAppTitle: '{{helpName}} not approved',
      inAppBody: 'The society did not approve {{helpName}}: {{reason}}',
      pushTitle: 'Domestic help not approved',
      pushBody: '{{helpName}} was not approved',
    },
    {
      inAppTitle: '{{helpName}} मंज़ूर नहीं',
      inAppBody: 'सोसाइटी ने {{helpName}} को मंज़ूरी नहीं दी: {{reason}}',
      pushTitle: 'घरेलू सहायक मंज़ूर नहीं',
      pushBody: '{{helpName}} को मंज़ूरी नहीं मिली',
    },
  ),
  def(
    'staff.help_link_ended',
    ['IN_APP', 'PUSH'],
    { helpName, unitLabel: s(30) },
    { helpName: 'Sunita Pawar', unitLabel: 'A-1203' },
    {
      inAppTitle: '{{helpName}} removed from {{unitLabel}}',
      inAppBody: '{{helpName}} no longer works for {{unitLabel}}. Add her again if she still comes.',
      pushTitle: 'Daily help removed',
      pushBody: '{{helpName}} removed from {{unitLabel}}',
    },
    {
      inAppTitle: '{{helpName}} को {{unitLabel}} से हटाया गया',
      inAppBody: '{{helpName}} अब {{unitLabel}} के लिए दर्ज नहीं हैं। अगर वे अब भी आती हैं तो फिर से जोड़ें।',
      pushTitle: 'घरेलू सहायक हटाए गए',
      pushBody: '{{helpName}} को {{unitLabel}} से हटाया गया',
    },
  ),
  def(
    'staff.help_blocked',
    ['IN_APP'],
    { helpName },
    { helpName: 'Sunita Pawar' },
    {
      inAppTitle: '{{helpName}} blocked at the gate',
      inAppBody:
        'The society has blocked {{helpName}}. The gate will not let her in. Contact the society office for details.',
    },
    {
      inAppTitle: '{{helpName}} गेट पर रोकी गईं',
      inAppBody:
        'सोसाइटी ने {{helpName}} को ब्लॉक किया है। गेट पर प्रवेश नहीं मिलेगा। जानकारी के लिए कार्यालय से संपर्क करें।',
    },
  ),
  def(
    'staff.help_credential_changed',
    ['IN_APP'],
    { helpName },
    { helpName: 'Sunita Pawar' },
    {
      inAppTitle: 'New gate pass for {{helpName}}',
      inAppBody: 'The passcode or QR card of {{helpName}} was changed. Show her the new card from the app.',
    },
    {
      inAppTitle: '{{helpName}} का नया गेट पास',
      inAppBody: '{{helpName}} का पासकोड या QR कार्ड बदला गया। ऐप से नया कार्ड दिखाएँ।',
    },
  ),
  def(
    'staff.blacklisted_entry_attempt',
    ['PUSH', 'SMS'],
    { personName: s(120, true), personType: s(20), reason: s(300), time: s(10) },
    { personName: 'Raju K', personType: 'Domestic help', reason: 'Theft complaint', time: '08:10' },
    {
      inAppTitle: 'Blocked person at the gate',
      inAppBody:
        '{{personName}} ({{personType}}), who is blocked, tried to enter at {{time}}. Reason: {{reason}}',
      pushTitle: 'Blocked entry attempt',
      pushBody: '{{personName}} ({{personType}}) tried to enter at {{time}}',
      smsBody: 'Blocked {{personType}} {{personName}} tried to enter the society at {{time}}.',
      smsDltCategory: 'SERVICE_IMPLICIT',
    },
    {
      inAppTitle: 'ब्लॉक व्यक्ति गेट पर',
      inAppBody:
        'ब्लॉक किए गए {{personName}} ({{personType}}) ने {{time}} बजे प्रवेश की कोशिश की। कारण: {{reason}}',
      pushTitle: 'ब्लॉक व्यक्ति का प्रवेश प्रयास',
      pushBody: '{{personName}} ({{personType}}) ने {{time}} बजे प्रवेश की कोशिश की',
      smsBody: 'ब्लॉक {{personType}} {{personName}} ने {{time}} बजे सोसाइटी में आने की कोशिश की।',
    },
    { deliveryClass: 'SAFETY', deepLink: '/staff' },
  ),
  def(
    'staff.credential_probe',
    ['IN_APP', 'PUSH'],
    { guardName: s(120), count: num(true) },
    { guardName: 'Main gate guard', count: 10 },
    {
      inAppTitle: 'Many wrong staff passes at the gate',
      inAppBody:
        '{{count}} staff or help passes entered by {{guardName}} were not recognised in the last 10 minutes.',
      pushTitle: 'Wrong passes at the gate',
      pushBody: '{{count}} unrecognised passes by {{guardName}}',
    },
    {
      inAppTitle: 'गेट पर कई गलत पास',
      inAppBody:
        'पिछले 10 मिनट में {{guardName}} द्वारा डाले गए {{count}} स्टाफ या सहायक पास पहचाने नहीं गए।',
      pushTitle: 'गेट पर गलत पास',
      pushBody: '{{guardName}} द्वारा {{count}} गलत पास',
    },
    { deepLink: '/staff' },
  ),
  def(
    'staff.verification_expiring',
    ['IN_APP', 'PUSH', 'EMAIL'],
    verVars,
    verSample,
    {
      inAppTitle: 'Verification of {{personName}} expires soon',
      inAppBody:
        'The {{verificationType}} verification of {{personName}} expires on {{expiresOn}} ({{days}} days).',
      pushTitle: 'Verification expiring',
      pushBody: '{{personName}}: {{verificationType}} expires on {{expiresOn}}',
      emailSubject: 'Verification of {{personName}} expires on {{expiresOn}}',
      emailHtml:
        '<p>The {{verificationType}} verification of <b>{{personName}}</b> expires on {{expiresOn}} ({{days}} days). Please renew it.</p>',
      emailText:
        'The {{verificationType}} verification of {{personName}} expires on {{expiresOn}} ({{days}} days). Please renew it.',
    },
    {
      inAppTitle: '{{personName}} का सत्यापन जल्द समाप्त',
      inAppBody:
        '{{personName}} का {{verificationType}} सत्यापन {{expiresOn}} को समाप्त होगा ({{days}} दिन)।',
      pushTitle: 'सत्यापन समाप्त होने वाला',
      pushBody: '{{personName}}: {{verificationType}} {{expiresOn}} को समाप्त',
    },
    { deepLink: '/staff?tab=verifications' },
  ),
  def(
    'staff.verification_expired',
    ['IN_APP', 'PUSH', 'EMAIL'],
    verVars,
    verSample,
    {
      inAppTitle: 'Verification of {{personName}} expired',
      inAppBody: 'The {{verificationType}} verification of {{personName}} expired on {{expiresOn}}.',
      pushTitle: 'Verification expired',
      pushBody: '{{personName}}: {{verificationType}} expired',
      emailSubject: 'Verification of {{personName}} expired',
      emailHtml:
        '<p>The {{verificationType}} verification of <b>{{personName}}</b> expired on {{expiresOn}}. Please submit a new one.</p>',
      emailText:
        'The {{verificationType}} verification of {{personName}} expired on {{expiresOn}}. Please submit a new one.',
    },
    {
      inAppTitle: '{{personName}} का सत्यापन समाप्त',
      inAppBody: '{{personName}} का {{verificationType}} सत्यापन {{expiresOn}} को समाप्त हो गया।',
      pushTitle: 'सत्यापन समाप्त',
      pushBody: '{{personName}}: {{verificationType}} समाप्त',
    },
    { deepLink: '/staff?tab=verifications' },
  ),
  def(
    'staff.verification_submitted',
    ['IN_APP'],
    { helpName, unitLabel: s(30) },
    { helpName: 'Sunita Pawar', unitLabel: 'A-1203' },
    {
      inAppTitle: 'Police verification to check',
      inAppBody: '{{unitLabel}} uploaded the police verification of {{helpName}}. Verify or reject it.',
    },
    {
      inAppTitle: 'पुलिस सत्यापन जाँचें',
      inAppBody: '{{unitLabel}} ने {{helpName}} का पुलिस सत्यापन अपलोड किया। सत्यापित या अस्वीकार करें।',
    },
    { deepLink: '/staff?tab=verifications&status=SUBMITTED' },
  ),
  def(
    'staff.verification_rejected',
    ['IN_APP', 'PUSH'],
    { helpName, reason: s(300) },
    { helpName: 'Sunita Pawar', reason: 'The document is not readable' },
    {
      inAppTitle: 'Police verification not accepted',
      inAppBody: 'The police verification of {{helpName}} was not accepted: {{reason}}',
      pushTitle: 'Verification not accepted',
      pushBody: 'Police verification of {{helpName}} not accepted',
    },
    {
      inAppTitle: 'पुलिस सत्यापन स्वीकार नहीं',
      inAppBody: '{{helpName}} का पुलिस सत्यापन स्वीकार नहीं हुआ: {{reason}}',
      pushTitle: 'सत्यापन स्वीकार नहीं',
      pushBody: '{{helpName}} का पुलिस सत्यापन स्वीकार नहीं हुआ',
    },
  ),
  def(
    'staff.roster_published',
    ['IN_APP', 'PUSH'],
    { count: num(true), firstDate: date() },
    { count: 6, firstDate: '2026-11-02' },
    {
      inAppTitle: 'Your new duty roster',
      inAppBody: '{{count}} shifts were published for you, starting {{firstDate}}.',
      pushTitle: 'Duty roster published',
      pushBody: '{{count}} shifts from {{firstDate}}',
    },
    {
      inAppTitle: 'आपका नया ड्यूटी रोस्टर',
      inAppBody: 'आपके लिए {{firstDate}} से {{count}} शिफ्ट प्रकाशित हुईं।',
      pushTitle: 'ड्यूटी रोस्टर प्रकाशित',
      pushBody: '{{firstDate}} से {{count}} शिफ्ट',
    },
    { deepLink: '/work/shift' },
  ),
  def(
    'staff.shift_changed',
    ['IN_APP', 'PUSH'],
    { shiftName: s(40), dutyDate: date(), change: s(120) },
    { shiftName: 'Morning', dutyDate: '2026-11-03', change: 'Time changed to 07:00 to 15:00' },
    {
      inAppTitle: 'Your shift changed',
      inAppBody: 'Your {{shiftName}} shift on {{dutyDate}}: {{change}}',
      pushTitle: 'Shift changed',
      pushBody: '{{shiftName}} on {{dutyDate}}: {{change}}',
    },
    {
      inAppTitle: 'आपकी शिफ्ट बदली',
      inAppBody: '{{dutyDate}} की आपकी {{shiftName}} शिफ्ट: {{change}}',
      pushTitle: 'शिफ्ट बदली',
      pushBody: '{{dutyDate}} की {{shiftName}}: {{change}}',
    },
    { deepLink: '/work/shift' },
  ),
  def(
    'staff.staff_absent',
    ['IN_APP', 'PUSH'],
    { count: num(true), names: s(500) },
    { count: 2, names: 'Ramesh Yadav, Imran Shaikh' },
    {
      inAppTitle: '{{count}} staff not checked in',
      inAppBody: 'Not checked in for their shift: {{names}}.',
      pushTitle: 'Staff absent',
      pushBody: '{{count}} staff not checked in: {{names}}',
    },
    {
      inAppTitle: '{{count}} स्टाफ हाज़िर नहीं',
      inAppBody: 'शिफ्ट के लिए हाज़िरी नहीं लगी: {{names}}।',
      pushTitle: 'स्टाफ अनुपस्थित',
      pushBody: '{{count}} स्टाफ हाज़िर नहीं: {{names}}',
    },
    { deepLink: '/staff?tab=roster' },
  ),
  def(
    'staff.leave_requested',
    ['IN_APP', 'PUSH'],
    { staffName: s(120, true), fromDate: date(), toDate: date(), leaveDays: s(6) },
    { staffName: 'Ramesh Yadav', fromDate: '2026-11-05', toDate: '2026-11-06', leaveDays: '2.0' },
    {
      inAppTitle: 'Leave request from {{staffName}}',
      inAppBody: '{{staffName}} asked for leave from {{fromDate}} to {{toDate}} ({{leaveDays}} days).',
      pushTitle: 'Leave request',
      pushBody: '{{staffName}}: {{fromDate}} to {{toDate}}',
    },
    {
      inAppTitle: '{{staffName}} का छुट्टी अनुरोध',
      inAppBody: '{{staffName}} ने {{fromDate}} से {{toDate}} तक छुट्टी माँगी ({{leaveDays}} दिन)।',
      pushTitle: 'छुट्टी अनुरोध',
      pushBody: '{{staffName}}: {{fromDate}} से {{toDate}}',
    },
    { deepLink: '/staff?tab=leave' },
  ),
  def(
    'staff.leave_decided',
    ['PUSH', 'SMS'],
    { leaveType: s(20), fromDate: date(), toDate: date(), decision: s(20, true), note: s(300) },
    { leaveType: 'Casual', fromDate: '2026-11-05', toDate: '2026-11-06', decision: 'approved', note: '' },
    {
      inAppTitle: 'Your leave was {{decision}}',
      inAppBody: 'Your {{leaveType}} leave from {{fromDate}} to {{toDate}} was {{decision}}. {{note}}',
      pushTitle: 'Leave {{decision}}',
      pushBody: '{{leaveType}} leave {{fromDate}} to {{toDate}} {{decision}}',
      smsBody: 'Your leave from {{fromDate}} to {{toDate}} was {{decision}}.',
      smsDltCategory: 'SERVICE_IMPLICIT',
    },
    {
      inAppTitle: 'आपकी छुट्टी: {{decision}}',
      inAppBody: '{{fromDate}} से {{toDate}} तक की आपकी {{leaveType}} छुट्टी: {{decision}}। {{note}}',
      pushTitle: 'छुट्टी: {{decision}}',
      pushBody: '{{fromDate}} से {{toDate}} की छुट्टी: {{decision}}',
      smsBody: '{{fromDate}} से {{toDate}} तक की आपकी छुट्टी: {{decision}}।',
    },
    { deepLink: '/work/leave' },
  ),
  def(
    'staff.agency_staff_suspended',
    ['IN_APP', 'EMAIL'],
    { vendorName: s(120, true), count: num(true) },
    { vendorName: 'SecureForce Services', count: 3 },
    {
      inAppTitle: 'Agency staff suspended',
      inAppBody:
        '{{vendorName}} was blocked, so its {{count}} active staff were suspended. Reassign their shifts.',
      emailSubject: 'Staff of {{vendorName}} suspended',
      emailHtml:
        '<p>{{vendorName}} was blocked, so its {{count}} active staff were suspended. Please reassign their upcoming shifts.</p>',
      emailText:
        '{{vendorName}} was blocked, so its {{count}} active staff were suspended. Please reassign their upcoming shifts.',
    },
    {
      inAppTitle: 'एजेंसी स्टाफ निलंबित',
      inAppBody:
        '{{vendorName}} ब्लॉक हुई, इसलिए उसके {{count}} सक्रिय स्टाफ निलंबित किए गए। उनकी शिफ्ट दोबारा सौंपें।',
    },
    { deepLink: '/staff?tab=staff' },
  ),
  def(
    'staff.review_pending_moderation',
    ['IN_APP'],
    { helpName },
    { helpName: 'Sunita Pawar' },
    {
      inAppTitle: 'Review to moderate',
      inAppBody: 'A resident reviewed {{helpName}}. Publish or hide the review.',
    },
    {
      inAppTitle: 'समीक्षा जाँचें',
      inAppBody: 'एक निवासी ने {{helpName}} की समीक्षा की। प्रकाशित करें या छिपाएँ।',
    },
    { deepLink: '/staff?tab=reviews' },
  ),
  def(
    'staff.review_hidden',
    ['IN_APP'],
    { helpName, note: s(200) },
    { helpName: 'Sunita Pawar', note: 'Personal remarks are not allowed' },
    {
      inAppTitle: 'Your review was hidden',
      inAppBody: 'Your review of {{helpName}} was hidden by the society: {{note}}',
    },
    {
      inAppTitle: 'आपकी समीक्षा छिपाई गई',
      inAppBody: 'सोसाइटी ने {{helpName}} की आपकी समीक्षा छिपा दी: {{note}}',
    },
  ),
  def(
    'staff.attendance_export_ready',
    ['IN_APP', 'EMAIL'],
    { month: s(7, true), format: s(4), link: s(500) },
    { month: '2026-10', format: 'XLSX', link: '' },
    {
      inAppTitle: 'Attendance export ready',
      inAppBody: 'The {{month}} staff attendance ({{format}}) is ready to download.',
      emailSubject: 'Staff attendance {{month}} is ready',
      emailHtml:
        '<p>The {{month}} staff attendance export ({{format}}) is ready. Open the app to download it.</p>',
      emailText: 'The {{month}} staff attendance export ({{format}}) is ready. Open the app to download it.',
    },
    {
      inAppTitle: 'हाज़िरी एक्सपोर्ट तैयार',
      inAppBody: '{{month}} की स्टाफ हाज़िरी ({{format}}) डाउनलोड के लिए तैयार है।',
    },
    { deepLink: '/staff?tab=attendance' },
  ),
];

let registered = false;
/** Idempotent: registers the definitions once per process. */
export function registerStaffTemplates(): void {
  if (registered) return;
  registerTemplates(MODULE_NO, STAFF_TEMPLATES);
  registered = true;
}
registerStaffTemplates();
