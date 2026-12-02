import { registerTemplates, type TemplateDefinition } from '../communication/communication.public';
import type { Channel, TemplateCategory } from '../communication/communication.constants';
import type { ChannelTexts, VariablesSchema } from '../communication/communication.types';
import { MODULE_NO, NOTIFY } from './amenities.constants';

/**
 * Section 10: the 12 `amenities.*` templates, registered in module 16's registry (module key `18`) when this file is imported
 * (`amenities.public.ts` imports it). They replace the metadata-only entries of `communication.registry.future.ts` (same keys, category
 * `COMMUNITY`, class `STANDARD`, same default channels). English and Hindi texts; Marathi and Gujarati fall back to English until translated.
 * Payloads never carry the check-in token; amounts go only to the booker and the flat's residents (BR-18-45).
 */
const s = (maxLength = 120, required = false) => ({ type: 'string' as const, required, maxLength });
const num = (required = false) => ({ type: 'number' as const, required });
const money = () => ({ type: 'money' as const, required: false });
const url = () => ({ type: 'url' as const, required: false });
const dt = () => ({ type: 'datetime' as const, required: false });
const c = 'COMMUNITY' as TemplateCategory;

function def(
  key: string,
  defaultChannels: Channel[],
  variables: VariablesSchema,
  sample: Record<string, unknown>,
  en: ChannelTexts,
  hi: ChannelTexts,
  allowed: Channel[] = [],
): TemplateDefinition {
  return {
    key,
    scope: 'SOCIETY',
    category: c,
    deliveryClass: 'STANDARD',
    defaultChannels,
    allowedChannels: [...new Set<Channel>([...defaultChannels, 'IN_APP', ...allowed])],
    variables,
    sample,
    countsTowardLimit: true,
    sendWhenClosed: false,
    deepLink: '/amenities/bookings/{{bookingId}}',
    text: { 'en-IN': en, 'hi-IN': hi },
  };
}

const bookingVars: VariablesSchema = {
  bookingId: num(true),
  bookingNo: s(30, true),
  amenityName: s(80, true),
  unitLabel: s(30),
  localDate: s(10),
  slotLabel: s(40),
  startAt: dt(),
  link: url(),
};
const bookingSample = {
  bookingId: 9001,
  bookingNo: 'BKG/2026-27/000123',
  amenityName: 'Clubhouse hall',
  unitLabel: 'A-1203',
  localDate: '2026-11-14',
  slotLabel: '17:00–21:00',
  startAt: '2026-11-14T11:30:00.000Z',
  link: 'https://my.societyapp.in/amenities/bookings/9001',
};

export const AMENITY_TEMPLATES: TemplateDefinition[] = [
  def(
    NOTIFY.bookingConfirmed,
    ['IN_APP', 'PUSH', 'WHATSAPP'],
    bookingVars,
    bookingSample,
    {
      inAppTitle: '{{amenityName}} booked',
      inAppBody:
        '{{bookingNo}} for {{unitLabel}} on {{localDate}}, {{slotLabel}} is confirmed. Show the QR code at the facility.',
      pushTitle: 'Booking confirmed',
      pushBody: '{{amenityName}} on {{localDate}}, {{slotLabel}}',
      whatsappTemplateName: 'amenity_booking_confirmed',
      whatsappCategory: 'UTILITY',
      whatsappParams: ['amenityName', 'localDate', 'slotLabel', 'bookingNo'],
      whatsappButtonVar: 'bookingId',
    },
    {
      inAppTitle: '{{amenityName}} बुक हो गया',
      inAppBody: '{{unitLabel}} के लिए {{localDate}}, {{slotLabel}} की बुकिंग {{bookingNo}} पक्की है।',
      pushTitle: 'बुकिंग पक्की',
      pushBody: '{{amenityName}}: {{localDate}}, {{slotLabel}}',
    },
  ),
  def(
    NOTIFY.pendingApproval,
    ['IN_APP'],
    bookingVars,
    bookingSample,
    {
      inAppTitle: '{{amenityName}}: sent for approval',
      inAppBody:
        'Your request for {{localDate}}, {{slotLabel}} is waiting for the committee. The slot is held for you.',
    },
    {
      inAppTitle: '{{amenityName}}: मंज़ूरी के लिए भेजा गया',
      inAppBody: '{{localDate}}, {{slotLabel}} का अनुरोध समिति के पास है। स्लॉट आपके लिए रोका गया है।',
    },
  ),
  def(
    NOTIFY.payNow,
    ['IN_APP', 'PUSH', 'WHATSAPP'],
    { ...bookingVars, amountPaise: money(), holdExpiresAt: dt() },
    { ...bookingSample, amountPaise: 1349600, holdExpiresAt: '2026-11-11T04:30:00.000Z' },
    {
      inAppTitle: '{{amenityName}} approved: pay to confirm',
      inAppBody: 'Pay {{amountPaise}} before {{holdExpiresAt}} to confirm {{localDate}}, {{slotLabel}}.',
      pushTitle: 'Booking approved',
      pushBody: 'Pay {{amountPaise}} to confirm {{amenityName}}',
      whatsappTemplateName: 'amenity_booking_pay_now',
      whatsappCategory: 'UTILITY',
      whatsappParams: ['amenityName', 'localDate', 'amountPaise'],
      whatsappButtonVar: 'bookingId',
    },
    {
      inAppTitle: '{{amenityName}} मंज़ूर: पुष्टि के लिए भुगतान करें',
      inAppBody: '{{holdExpiresAt}} से पहले {{amountPaise}} चुकाएँ।',
      pushTitle: 'बुकिंग मंज़ूर',
      pushBody: '{{amenityName}} के लिए {{amountPaise}} चुकाएँ',
    },
  ),
  def(
    NOTIFY.bookingRejected,
    ['IN_APP', 'PUSH'],
    { ...bookingVars, reason: s(500) },
    { ...bookingSample, reason: 'The hall is reserved for the AGM' },
    {
      inAppTitle: '{{amenityName}} request not approved',
      inAppBody: '{{localDate}}, {{slotLabel}}: {{reason}}',
      pushTitle: 'Booking not approved',
      pushBody: '{{amenityName}} on {{localDate}}',
    },
    {
      inAppTitle: '{{amenityName}} का अनुरोध मंज़ूर नहीं',
      inAppBody: '{{localDate}}, {{slotLabel}}: {{reason}}',
      pushTitle: 'बुकिंग मंज़ूर नहीं',
      pushBody: '{{amenityName}}, {{localDate}}',
    },
  ),
  def(
    NOTIFY.bookingExpired,
    ['IN_APP', 'PUSH'],
    bookingVars,
    bookingSample,
    {
      inAppTitle: '{{amenityName}} hold expired',
      inAppBody:
        'The hold for {{localDate}}, {{slotLabel}} ended and the slot was released. You can book again.',
      pushTitle: 'Booking expired',
      pushBody: '{{amenityName}} on {{localDate}} was released',
    },
    {
      inAppTitle: '{{amenityName}} की होल्ड समाप्त',
      inAppBody: '{{localDate}}, {{slotLabel}} का स्लॉट छोड़ दिया गया। आप फिर से बुक कर सकते हैं।',
      pushTitle: 'बुकिंग समाप्त',
      pushBody: '{{amenityName}}, {{localDate}}',
    },
  ),
  def(
    NOTIFY.bookingCancelled,
    ['IN_APP', 'PUSH', 'WHATSAPP'],
    { ...bookingVars, source: s(10), reason: s(500), creditedPaise: money() },
    { ...bookingSample, source: 'BLACKOUT', reason: 'Pool closed: deep cleaning', creditedPaise: 849600 },
    {
      inAppTitle: '{{amenityName}} booking cancelled',
      inAppBody:
        '{{localDate}}, {{slotLabel}} was cancelled ({{reason}}). Credited to your flat: {{creditedPaise}}.',
      pushTitle: 'Booking cancelled',
      pushBody: '{{amenityName}} on {{localDate}}: {{reason}}',
      whatsappTemplateName: 'amenity_booking_cancelled',
      whatsappCategory: 'UTILITY',
      whatsappParams: ['amenityName', 'localDate', 'reason'],
    },
    {
      inAppTitle: '{{amenityName}} की बुकिंग रद्द',
      inAppBody: '{{localDate}}, {{slotLabel}} रद्द ({{reason}})। फ्लैट खाते में जमा: {{creditedPaise}}।',
      pushTitle: 'बुकिंग रद्द',
      pushBody: '{{amenityName}}, {{localDate}}: {{reason}}',
    },
  ),
  def(
    NOTIFY.waitlistOffer,
    ['IN_APP', 'PUSH', 'WHATSAPP'],
    { ...bookingVars, holdExpiresAt: dt() },
    { ...bookingSample, holdExpiresAt: '2026-11-10T06:30:00.000Z' },
    {
      inAppTitle: '{{amenityName}} is free for you',
      inAppBody:
        'A slot you waited for ({{localDate}}, {{slotLabel}}) is offered to you until {{holdExpiresAt}}.',
      pushTitle: 'Waitlist offer',
      pushBody: 'Accept {{amenityName}} on {{localDate}} before it is offered to the next person',
      whatsappTemplateName: 'amenity_waitlist_offer',
      whatsappCategory: 'UTILITY',
      whatsappParams: ['amenityName', 'localDate', 'slotLabel'],
      whatsappButtonVar: 'bookingId',
    },
    {
      inAppTitle: '{{amenityName}} आपके लिए खाली है',
      inAppBody: '{{localDate}}, {{slotLabel}} का स्लॉट {{holdExpiresAt}} तक आपके लिए है।',
      pushTitle: 'वेटलिस्ट ऑफ़र',
      pushBody: '{{amenityName}}, {{localDate}} स्वीकार करें',
    },
  ),
  def(
    NOTIFY.bookingReminder,
    ['PUSH', 'WHATSAPP'],
    bookingVars,
    bookingSample,
    {
      inAppTitle: 'Reminder: {{amenityName}}',
      inAppBody: '{{localDate}}, {{slotLabel}}. Show the QR code at the facility.',
      pushTitle: 'Booking reminder',
      pushBody: '{{amenityName}} on {{localDate}}, {{slotLabel}}',
      whatsappTemplateName: 'amenity_booking_reminder',
      whatsappCategory: 'UTILITY',
      whatsappParams: ['amenityName', 'localDate', 'slotLabel'],
    },
    {
      inAppTitle: 'याद दिलाना: {{amenityName}}',
      inAppBody: '{{localDate}}, {{slotLabel}}। सुविधा पर QR कोड दिखाएँ।',
      pushTitle: 'बुकिंग याद',
      pushBody: '{{amenityName}}, {{localDate}}, {{slotLabel}}',
    },
  ),
  def(
    NOTIFY.bookingNoShow,
    ['IN_APP'],
    bookingVars,
    bookingSample,
    {
      inAppTitle: '{{amenityName}}: marked no-show',
      inAppBody:
        'Nobody checked in for {{localDate}}, {{slotLabel}}. The fee is kept; any deposit is refunded.',
    },
    {
      inAppTitle: '{{amenityName}}: उपस्थित नहीं',
      inAppBody:
        '{{localDate}}, {{slotLabel}} पर कोई चेक-इन नहीं हुआ। शुल्क नहीं लौटेगा; जमा राशि लौटाई जाएगी।',
    },
  ),
  def(
    NOTIFY.damageRecorded,
    ['IN_APP', 'PUSH'],
    { ...bookingVars, amountPaise: money(), note: s(1000) },
    { ...bookingSample, amountPaise: 120000, note: 'One chair broken' },
    {
      inAppTitle: 'Damage recorded: {{amenityName}}',
      inAppBody: '{{amountPaise}} recorded for {{bookingNo}}: {{note}}. The committee will decide.',
      pushTitle: 'Damage recorded',
      pushBody: '{{amenityName}}: {{amountPaise}}',
    },
    {
      inAppTitle: 'नुकसान दर्ज: {{amenityName}}',
      inAppBody: '{{bookingNo}} के लिए {{amountPaise}} दर्ज: {{note}}। समिति निर्णय लेगी।',
      pushTitle: 'नुकसान दर्ज',
      pushBody: '{{amenityName}}: {{amountPaise}}',
    },
  ),
  def(
    NOTIFY.damageDecided,
    ['IN_APP', 'PUSH'],
    {
      ...bookingVars,
      decision: s(10, true),
      chargedPaise: money(),
      deductedPaise: money(),
      billedPaise: money(),
      reason: s(500),
    },
    {
      ...bookingSample,
      decision: 'CHARGE',
      chargedPaise: 700000,
      deductedPaise: 500000,
      billedPaise: 200000,
      reason: 'Two chairs',
    },
    {
      inAppTitle: 'Damage decision: {{amenityName}}',
      inAppBody:
        '{{decision}}: {{chargedPaise}} ({{deductedPaise}} from the deposit, {{billedPaise}} billed to the flat). {{reason}}',
      pushTitle: 'Damage decided',
      pushBody: '{{amenityName}}: {{decision}}',
    },
    {
      inAppTitle: 'नुकसान पर निर्णय: {{amenityName}}',
      inAppBody: '{{decision}}: {{chargedPaise}} (जमा से {{deductedPaise}}, बिल {{billedPaise}})। {{reason}}',
      pushTitle: 'नुकसान का निर्णय',
      pushBody: '{{amenityName}}: {{decision}}',
    },
  ),
  def(
    NOTIFY.latePayment,
    ['IN_APP', 'EMAIL'],
    { ...bookingVars, amountPaise: money() },
    { ...bookingSample, amountPaise: 1349600 },
    {
      inAppTitle: 'Payment received after the booking ended',
      inAppBody:
        '{{amountPaise}} for {{bookingNo}} arrived after the hold ended. It is kept as your flat advance and adjusts against dues; ask the office for a refund.',
      emailSubject: 'Payment for {{amenityName}} kept as advance',
      emailHtml:
        '<p>Your payment of {{amountPaise}} for {{bookingNo}} ({{amenityName}}, {{localDate}}) arrived after the booking ended.</p><p>It is kept as your flat advance and will adjust against your next dues. Ask the society office if you want a refund.</p>',
      emailText:
        'Your payment of {{amountPaise}} for {{bookingNo}} ({{amenityName}}, {{localDate}}) arrived after the booking ended. It is kept as your flat advance and will adjust against your next dues. Ask the society office if you want a refund.',
    },
    {
      inAppTitle: 'बुकिंग समाप्त होने के बाद भुगतान मिला',
      inAppBody:
        '{{bookingNo}} के लिए {{amountPaise}} होल्ड समाप्त होने के बाद आया। यह फ्लैट के अग्रिम में रखा गया है।',
    },
  ),
];

let registered = false;
/** Idempotent: registers the definitions once per process. */
export function registerAmenityTemplates(): void {
  if (registered) return;
  registerTemplates(MODULE_NO, AMENITY_TEMPLATES);
  registered = true;
}
registerAmenityTemplates();
