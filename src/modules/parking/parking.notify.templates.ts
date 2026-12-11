import { registerTemplates, type TemplateDefinition } from '../communication/communication.public';
import type { Channel, DeliveryClass, TemplateCategory } from '../communication/communication.constants';
import type { ChannelTexts, VariablesSchema } from '../communication/communication.types';
import { MODULE_NO, NOTIFY, type ViolationStatus } from './parking.constants';

/**
 * Section 10: the 26 `parking.*` templates, registered in module 16's registry (module key `19`) when this file is imported (`parking.public.ts`
 * imports it). They replace the metadata-only entries of `communication.registry.future.ts` (same keys, category `COMMUNITY`, same default
 * channels). English and Hindi texts; Marathi and Gujarati fall back to English until translated.
 * Deviation: `parking.blocking_alert` is delivery class `SAFETY` (the future registry says STANDARD) because section 10 requires it to be sent
 * while the society is SUSPENDED and module 16 (BR-16-20) sends only OTP, SAFETY, SECURITY and TRANSACTIONAL then; SAFETY also allows SMS.
 * Data never carries reporter identity, phone numbers or document links (BR-19-44, section 10); amounts are paise (`money`, module 16 formats ₹).
 */
const s = (maxLength = 120, required = false) => ({ type: 'string' as const, required, maxLength });
const num = (required = false) => ({ type: 'number' as const, required });
const money = () => ({ type: 'money' as const, required: false });
const date = () => ({ type: 'date' as const, required: false });
const dt = () => ({ type: 'datetime' as const, required: false });
const url = () => ({ type: 'url' as const, required: false });

function def(
  key: string,
  defaultChannels: Channel[],
  variables: VariablesSchema,
  sample: Record<string, unknown>,
  en: ChannelTexts,
  hi: ChannelTexts,
  o: {
    deliveryClass?: DeliveryClass;
    deepLink?: string;
    category?: TemplateCategory;
    /** The app of the link when it is not the resident app (admin and guard keys, README section 10). */
    audience?: TemplateDefinition['audience'];
  } = {},
): TemplateDefinition {
  const deliveryClass = o.deliveryClass ?? 'STANDARD';
  const allowed = new Set<Channel>([...defaultChannels, 'IN_APP']);
  if (deliveryClass === 'SAFETY' || deliveryClass === 'TRANSACTIONAL') allowed.add('SMS');
  return {
    key,
    scope: 'SOCIETY',
    category: o.category ?? 'COMMUNITY',
    deliveryClass,
    defaultChannels,
    allowedChannels: [...allowed],
    variables,
    sample,
    countsTowardLimit: deliveryClass !== 'SAFETY',
    sendWhenClosed: false,
    deepLink: o.deepLink ?? '/me/parking',
    ...(o.audience ? { audience: o.audience } : {}),
    text: { 'en-IN': en, 'hi-IN': hi },
  };
}

const allotVars: VariablesSchema = {
  allotmentId: num(true),
  unitLabel: s(30, true),
  slotCode: s(20, true),
  tenure: s(20),
  fromDate: date(),
  toDate: date(),
  monthlyChargePaise: money(),
};
const allotSample = {
  allotmentId: 9101,
  unitLabel: 'A-1203',
  slotCode: 'B1-045',
  tenure: 'SOCIETY_ALLOTTED',
  fromDate: '2026-11-16',
  toDate: '2026-12-31',
  monthlyChargePaise: 50000,
};
const vehicleVars: VariablesSchema = {
  vehicleId: num(true),
  regNoDisplay: s(16, true),
  unitLabel: s(30),
  reason: s(300),
};
const vehicleSample = {
  vehicleId: 3301,
  regNoDisplay: 'MH 12 AB 1234',
  unitLabel: 'A-1203',
  reason: 'RC photo is not readable',
};
const violationVars: VariablesSchema = {
  violationId: num(true),
  violationNo: s(30, true),
  violationType: s(24),
  regNo: s(16),
  slotCode: s(20),
  place: s(120),
  status: s(16),
  statusLabel: s(40),
  statusLabelHi: s(40),
  vehicle: s(40),
  vehicleHi: s(40),
};
const violationSample = {
  violationId: 4401,
  violationNo: 'PVL/2026-27/000012',
  violationType: 'WRONG_SLOT',
  regNo: 'MH14XY9999',
  slotCode: 'B1-045',
  place: 'B1-045',
  status: 'OWNER_NOTIFIED',
  statusLabel: 'sent to the vehicle owner',
  statusLabelHi: 'वाहन मालिक को भेजी गई',
  vehicle: 'Vehicle MH14XY9999',
  vehicleHi: 'वाहन MH14XY9999',
};

/** Readable violation status for `parking.violation_update` (en, hi): the templates never show the raw enum. */
const VIOLATION_STATUS_LABELS: Record<ViolationStatus, [string, string]> = {
  OPEN: ['open', 'खुली'],
  OWNER_NOTIFIED: ['sent to the vehicle owner', 'वाहन मालिक को भेजी गई'],
  ACKNOWLEDGED: ['acknowledged by the vehicle owner', 'वाहन मालिक द्वारा स्वीकार की गई'],
  ESCALATED: ['escalated to the society office', 'सोसाइटी कार्यालय को भेजी गई'],
  RESOLVED: ['resolved', 'हल हो गई'],
  DISMISSED: ['dismissed', 'खारिज कर दी गई'],
};
/**
 * The text variables of the violation templates: `statusLabel` / `statusLabelHi` and `vehicle` / `vehicleHi` ("Vehicle MH12AB1234" or
 * "A vehicle" when no plate was noted, so the unidentified text reads well either way).
 */
export function violationTextVars(status: ViolationStatus, regNo: string | null | undefined) {
  const [statusLabel, statusLabelHi] = VIOLATION_STATUS_LABELS[status];
  const plate = regNo?.trim();
  return {
    statusLabel,
    statusLabelHi,
    vehicle: plate ? `Vehicle ${plate}` : 'A vehicle',
    vehicleHi: plate ? `वाहन ${plate}` : 'एक वाहन',
  };
}
const waitVars: VariablesSchema = {
  waitlistId: num(true),
  unitLabel: s(30),
  slotCode: s(20),
  vehicleClass: s(12),
  offerExpiresAt: dt(),
};
const waitSample = {
  waitlistId: 4105,
  unitLabel: 'C-0704',
  slotCode: 'B2-010',
  vehicleClass: 'FOUR_WHEELER',
  offerExpiresAt: '2026-11-23T04:30:00.000Z',
};
const drawVars: VariablesSchema = {
  drawRef: s(30, true),
  drawKey: s(30, true),
  vehicleClass: s(12),
  slots: num(),
  entries: num(),
  outcome: s(20),
  link: url(),
};
const drawSample = {
  drawRef: 'PLO/2026-27/000001',
  drawKey: 'PLO-2026-27-000001',
  vehicleClass: 'FOUR_WHEELER',
  slots: 3,
  entries: 5,
  outcome: 'CONFIRMED',
  link: 'https://my.societyapp.in/me/parking/draws/PLO-2026-27-000001',
};
const guestVars: VariablesSchema = {
  allotmentId: num(true),
  guestName: s(80),
  guestRegNo: s(16),
  slotCode: s(20, true),
  hostUnitLabel: s(30),
  guestEndsAt: dt(),
};
const guestSample = {
  allotmentId: 9188,
  guestName: 'Kunal Mehta',
  guestRegNo: 'GJ01CD5678',
  slotCode: 'G-03',
  hostUnitLabel: 'B-0402',
  guestEndsAt: '2026-11-16T16:30:00.000Z',
};

export const PARKING_TEMPLATES: TemplateDefinition[] = [
  def(
    NOTIFY.allotmentCreated,
    ['IN_APP', 'PUSH', 'EMAIL'],
    allotVars,
    allotSample,
    {
      inAppTitle: 'Parking slot {{slotCode}} allotted',
      inAppBody: 'Slot {{slotCode}} is allotted to {{unitLabel}} from {{fromDate}}.',
      pushTitle: 'Parking slot allotted',
      pushBody: 'Slot {{slotCode}} for {{unitLabel}} from {{fromDate}}',
      emailSubject: 'Parking slot {{slotCode}} allotted to {{unitLabel}}',
      emailHtml:
        '<p>Parking slot <b>{{slotCode}}</b> is allotted to {{unitLabel}} from {{fromDate}}.</p><p>Monthly charge: {{monthlyChargePaise}}.</p>',
      emailText:
        'Parking slot {{slotCode}} is allotted to {{unitLabel}} from {{fromDate}}. Monthly charge: {{monthlyChargePaise}}.',
    },
    {
      inAppTitle: 'पार्किंग स्लॉट {{slotCode}} आवंटित',
      inAppBody: 'स्लॉट {{slotCode}} {{fromDate}} से {{unitLabel}} को आवंटित है।',
      pushTitle: 'पार्किंग स्लॉट आवंटित',
      pushBody: '{{unitLabel}} के लिए स्लॉट {{slotCode}}, {{fromDate}} से',
    },
  ),
  def(
    NOTIFY.allotmentEnded,
    ['IN_APP', 'PUSH'],
    allotVars,
    allotSample,
    {
      inAppTitle: 'Parking slot {{slotCode}} ends',
      inAppBody: 'The allotment of slot {{slotCode}} to {{unitLabel}} ends on {{toDate}}.',
      pushTitle: 'Parking allotment ends',
      pushBody: 'Slot {{slotCode}} ends on {{toDate}}',
    },
    {
      inAppTitle: 'पार्किंग स्लॉट {{slotCode}} समाप्त',
      inAppBody: '{{unitLabel}} का स्लॉट {{slotCode}} {{toDate}} को समाप्त होगा।',
      pushTitle: 'पार्किंग आवंटन समाप्त',
      pushBody: 'स्लॉट {{slotCode}} {{toDate}} को समाप्त',
    },
  ),
  def(
    NOTIFY.allotmentConflict,
    ['IN_APP'],
    allotVars,
    allotSample,
    {
      inAppTitle: 'Allotment could not start',
      inAppBody:
        'The scheduled allotment of slot {{slotCode}} to {{unitLabel}} clashes with another allotment. Please review it.',
    },
    {
      inAppTitle: 'आवंटन शुरू नहीं हो सका',
      inAppBody: '{{unitLabel}} के लिए स्लॉट {{slotCode}} का आवंटन दूसरे आवंटन से टकराता है। कृपया देखें।',
    },
    { deepLink: '/parking/allotments/{{allotmentId}}', audience: 'ADMIN' },
  ),
  def(
    NOTIFY.vehiclePending,
    ['IN_APP'],
    vehicleVars,
    vehicleSample,
    {
      inAppTitle: 'Vehicle waiting for verification',
      inAppBody: '{{regNoDisplay}} of {{unitLabel}} is waiting for verification.',
    },
    {
      inAppTitle: 'वाहन सत्यापन की प्रतीक्षा में',
      inAppBody: '{{unitLabel}} का वाहन {{regNoDisplay}} सत्यापन की प्रतीक्षा में है।',
    },
    { deepLink: '/parking/vehicles/{{vehicleId}}', audience: 'ADMIN' },
  ),
  def(
    NOTIFY.vehicleVerified,
    ['IN_APP', 'PUSH'],
    vehicleVars,
    vehicleSample,
    {
      inAppTitle: 'Vehicle verified',
      inAppBody: '{{regNoDisplay}} is verified. Guards will see it at the gate.',
      pushTitle: 'Vehicle verified',
      pushBody: '{{regNoDisplay}} is verified',
    },
    {
      inAppTitle: 'वाहन सत्यापित',
      inAppBody: '{{regNoDisplay}} सत्यापित है। गार्ड इसे गेट पर देख पाएंगे।',
      pushTitle: 'वाहन सत्यापित',
      pushBody: '{{regNoDisplay}} सत्यापित है',
    },
  ),
  def(
    NOTIFY.vehicleRejected,
    ['IN_APP', 'PUSH'],
    vehicleVars,
    vehicleSample,
    {
      inAppTitle: 'Vehicle not verified',
      inAppBody: '{{regNoDisplay}} was not verified: {{reason}}',
      pushTitle: 'Vehicle not verified',
      pushBody: '{{regNoDisplay}}: {{reason}}',
    },
    {
      inAppTitle: 'वाहन सत्यापित नहीं हुआ',
      inAppBody: '{{regNoDisplay}} सत्यापित नहीं हुआ: {{reason}}',
      pushTitle: 'वाहन सत्यापित नहीं हुआ',
      pushBody: '{{regNoDisplay}}: {{reason}}',
    },
  ),
  def(
    NOTIFY.vehicleBlocked,
    ['IN_APP', 'PUSH'],
    vehicleVars,
    vehicleSample,
    {
      inAppTitle: 'Vehicle blocked',
      inAppBody: '{{regNoDisplay}} of {{unitLabel}} is blocked at the gate: {{reason}}',
      pushTitle: 'Vehicle blocked',
      pushBody: '{{regNoDisplay}} is blocked at the gate',
    },
    {
      inAppTitle: 'वाहन रोका गया',
      inAppBody: '{{unitLabel}} का वाहन {{regNoDisplay}} गेट पर रोका गया है: {{reason}}',
      pushTitle: 'वाहन रोका गया',
      pushBody: '{{regNoDisplay}} गेट पर रोका गया है',
    },
  ),
  def(
    NOTIFY.vehicleRemoved,
    ['IN_APP'],
    { ...vehicleVars, stickerNos: s(200) },
    { ...vehicleSample, stickerNos: 'PKS/2026-27/000045' },
    {
      inAppTitle: 'Vehicle removed by resident',
      inAppBody: '{{unitLabel}} removed {{regNoDisplay}}. Collect sticker {{stickerNos}}.',
    },
    {
      inAppTitle: 'निवासी ने वाहन हटाया',
      inAppBody: '{{unitLabel}} ने {{regNoDisplay}} हटाया। स्टिकर {{stickerNos}} वापस लें।',
    },
    { deepLink: '/parking/vehicles/{{vehicleId}}', audience: 'ADMIN' },
  ),
  def(
    NOTIFY.documentExpiring,
    ['IN_APP', 'PUSH', 'WHATSAPP'],
    { ...vehicleVars, document: s(20, true), validTo: date(), daysLeft: num() },
    { ...vehicleSample, document: 'INSURANCE', validTo: '2027-03-10', daysLeft: 7 },
    {
      inAppTitle: '{{document}} of {{regNoDisplay}} expires soon',
      inAppBody:
        'The {{document}} of {{regNoDisplay}} expires on {{validTo}} ({{daysLeft}} days). Please renew it and upload the new copy.',
      pushTitle: '{{document}} expires soon',
      pushBody: '{{regNoDisplay}}: {{document}} expires on {{validTo}}',
    },
    {
      inAppTitle: '{{regNoDisplay}} का {{document}} जल्द समाप्त',
      inAppBody:
        '{{regNoDisplay}} का {{document}} {{validTo}} को समाप्त होगा ({{daysLeft}} दिन)। कृपया नवीनीकरण करें।',
      pushTitle: '{{document}} जल्द समाप्त',
      pushBody: '{{regNoDisplay}}: {{document}} {{validTo}} को समाप्त',
    },
  ),
  def(
    NOTIFY.documentExpired,
    ['IN_APP', 'PUSH'],
    { ...vehicleVars, document: s(20, true), validTo: date() },
    { ...vehicleSample, document: 'PUC', validTo: '2026-11-16' },
    {
      inAppTitle: '{{document}} of {{regNoDisplay}} expired',
      inAppBody: 'The {{document}} of {{regNoDisplay}} expired on {{validTo}}. Upload the renewed copy.',
      pushTitle: '{{document}} expired',
      pushBody: '{{regNoDisplay}}: {{document}} expired on {{validTo}}',
    },
    {
      inAppTitle: '{{regNoDisplay}} का {{document}} समाप्त',
      inAppBody: '{{regNoDisplay}} का {{document}} {{validTo}} को समाप्त हो गया। नई प्रति अपलोड करें।',
      pushTitle: '{{document}} समाप्त',
      pushBody: '{{regNoDisplay}}: {{document}} समाप्त',
    },
  ),
  def(
    NOTIFY.stickerRenewalDue,
    ['IN_APP', 'PUSH'],
    { stickerId: num(true), stickerNo: s(30, true), regNoDisplay: s(16), validTo: date() },
    { stickerId: 801, stickerNo: 'PKS/2026-27/000045', regNoDisplay: 'MH 12 AB 1234', validTo: '2027-11-01' },
    {
      inAppTitle: 'Parking sticker renewal due',
      inAppBody:
        'Sticker {{stickerNo}} of {{regNoDisplay}} is valid until {{validTo}}. Renew it at the society office.',
      pushTitle: 'Sticker renewal due',
      pushBody: '{{stickerNo}} valid until {{validTo}}',
    },
    {
      inAppTitle: 'पार्किंग स्टिकर नवीनीकरण',
      inAppBody:
        '{{regNoDisplay}} का स्टिकर {{stickerNo}} {{validTo}} तक मान्य है। सोसाइटी ऑफिस में नवीनीकरण करें।',
      pushTitle: 'स्टिकर नवीनीकरण',
      pushBody: '{{stickerNo}} {{validTo}} तक मान्य',
    },
  ),
  def(
    NOTIFY.guestParked,
    ['IN_APP'],
    guestVars,
    guestSample,
    {
      inAppTitle: 'Guest parked in {{slotCode}}',
      inAppBody: '{{guestName}} ({{guestRegNo}}) is parked in guest slot {{slotCode}} until {{guestEndsAt}}.',
    },
    {
      inAppTitle: 'मेहमान {{slotCode}} में पार्क',
      inAppBody: '{{guestName}} ({{guestRegNo}}) गेस्ट स्लॉट {{slotCode}} में {{guestEndsAt}} तक पार्क है।',
    },
  ),
  def(
    NOTIFY.guestOverstay,
    ['PUSH', 'IN_APP'],
    guestVars,
    guestSample,
    {
      inAppTitle: 'Guest parking time is over',
      inAppBody:
        'The guest car {{guestRegNo}} in slot {{slotCode}} ({{hostUnitLabel}}) was due out at {{guestEndsAt}}.',
      pushTitle: 'Guest parking overstay',
      pushBody: '{{guestRegNo}} in {{slotCode}} was due out at {{guestEndsAt}}',
    },
    {
      inAppTitle: 'मेहमान पार्किंग का समय समाप्त',
      inAppBody:
        'स्लॉट {{slotCode}} ({{hostUnitLabel}}) में मेहमान की कार {{guestRegNo}} को {{guestEndsAt}} तक निकलना था।',
      pushTitle: 'मेहमान पार्किंग समय से अधिक',
      pushBody: '{{slotCode}} में {{guestRegNo}}, समय {{guestEndsAt}} तक था',
    },
  ),
  def(
    NOTIFY.violationOwner,
    ['PUSH', 'IN_APP'],
    violationVars,
    violationSample,
    {
      inAppTitle: 'Please move your vehicle',
      inAppBody: 'Your vehicle {{regNo}} is parked in {{place}}, please move it.',
      pushTitle: 'Please move your vehicle',
      pushBody: 'Your vehicle {{regNo}} is parked in {{place}}, please move it.',
    },
    {
      inAppTitle: 'कृपया अपना वाहन हटाएं',
      inAppBody: 'आपका वाहन {{regNo}} {{place}} में पार्क है, कृपया इसे हटाएं।',
      pushTitle: 'कृपया अपना वाहन हटाएं',
      pushBody: 'आपका वाहन {{regNo}} {{place}} में पार्क है, कृपया इसे हटाएं।',
    },
  ),
  def(
    NOTIFY.violationUnidentified,
    ['IN_APP', 'PUSH'],
    violationVars,
    violationSample,
    {
      inAppTitle: 'Parking complaint {{violationNo}}',
      inAppBody: '{{vehicle}} at {{place}} could not be matched to a flat. Please check it.',
      pushTitle: 'Unidentified vehicle',
      pushBody: '{{violationNo}}: vehicle at {{place}}',
    },
    {
      inAppTitle: 'पार्किंग शिकायत {{violationNo}}',
      inAppBody: '{{place}} पर {{vehicleHi}} किसी फ्लैट से मेल नहीं खाता। कृपया जांचें।',
      pushTitle: 'अज्ञात वाहन',
      pushBody: '{{violationNo}}: {{place}} पर वाहन',
    },
    { deepLink: '/gate/parking/violations', audience: 'GATE' },
  ),
  def(
    NOTIFY.violationUpdate,
    ['PUSH'],
    violationVars,
    violationSample,
    {
      inAppTitle: 'Update on {{violationNo}}',
      inAppBody: 'Your parking complaint {{violationNo}} is now {{statusLabel}}.',
      pushTitle: 'Parking complaint update',
      pushBody: '{{violationNo}} is now {{statusLabel}}',
    },
    {
      inAppTitle: '{{violationNo}} पर अपडेट',
      inAppBody: 'आपकी पार्किंग शिकायत {{violationNo}} अब {{statusLabelHi}} है।',
      pushTitle: 'पार्किंग शिकायत अपडेट',
      pushBody: '{{violationNo}} अब {{statusLabelHi}} है',
    },
  ),
  def(
    NOTIFY.violationEscalated,
    ['PUSH', 'IN_APP'],
    violationVars,
    violationSample,
    {
      inAppTitle: 'Parking complaint escalated',
      inAppBody: '{{violationNo}} ({{regNo}} at {{place}}) is not resolved yet and needs attention.',
      pushTitle: 'Parking complaint escalated',
      pushBody: '{{violationNo}} needs attention',
    },
    {
      inAppTitle: 'पार्किंग शिकायत आगे बढ़ाई गई',
      inAppBody: '{{violationNo}} ({{place}} पर {{regNo}}) अभी हल नहीं हुई है।',
      pushTitle: 'पार्किंग शिकायत आगे बढ़ाई गई',
      pushBody: '{{violationNo}} पर ध्यान दें',
    },
    { deepLink: '/parking/violations/{{violationId}}', audience: 'ADMIN' },
  ),
  def(
    NOTIFY.blockingAlert,
    ['PUSH', 'SMS'],
    violationVars,
    { ...violationSample, violationType: 'BLOCKING' },
    {
      inAppTitle: 'Your vehicle is blocking a car',
      inAppBody: 'Your vehicle {{regNo}} is blocking a car at {{place}}. Please move it now.',
      pushTitle: 'Your vehicle is blocking a car',
      pushBody: 'Your vehicle {{regNo}} is blocking a car at {{place}}. Please move it now.',
      smsBody: 'Your vehicle {{regNo}} is blocking a car at {{place}}. Please move it now.',
      smsDltCategory: 'SERVICE_IMPLICIT',
    },
    {
      inAppTitle: 'आपका वाहन दूसरी कार को रोक रहा है',
      inAppBody: 'आपका वाहन {{regNo}} {{place}} पर एक कार को रोक रहा है। कृपया तुरंत हटाएं।',
      pushTitle: 'आपका वाहन रास्ता रोक रहा है',
      pushBody: 'आपका वाहन {{regNo}} {{place}} पर एक कार को रोक रहा है। कृपया तुरंत हटाएं।',
      smsBody: 'आपका वाहन {{regNo}} {{place}} पर एक कार को रोक रहा है। कृपया तुरंत हटाएं।',
    },
    { deliveryClass: 'SAFETY' },
  ),
  def(
    NOTIFY.repeatOffenderWarning,
    ['IN_APP', 'EMAIL'],
    { unitLabel: s(30, true), confirmedCount: num(true), windowDays: num() },
    { unitLabel: 'C-0704', confirmedCount: 3, windowDays: 30 },
    {
      inAppTitle: 'Parking rules warning',
      inAppBody:
        '{{unitLabel}} has {{confirmedCount}} confirmed parking violations in the last {{windowDays}} days. Further violations may be fined.',
      emailSubject: 'Parking rules warning for {{unitLabel}}',
      emailHtml:
        '<p>{{unitLabel}} has <b>{{confirmedCount}}</b> confirmed parking violations in the last {{windowDays}} days.</p><p>Please park only in your allotted slot. Further violations may be fined by the committee.</p>',
      emailText:
        '{{unitLabel}} has {{confirmedCount}} confirmed parking violations in the last {{windowDays}} days. Please park only in your allotted slot. Further violations may be fined by the committee.',
    },
    {
      inAppTitle: 'पार्किंग नियम चेतावनी',
      inAppBody:
        '{{unitLabel}} के पिछले {{windowDays}} दिनों में {{confirmedCount}} पुष्ट पार्किंग उल्लंघन हैं। आगे जुर्माना लग सकता है।',
    },
  ),
  def(
    NOTIFY.unknownVehicle,
    ['IN_APP'],
    { regNo: s(16), visitorEntryId: num() },
    { regNo: 'KA01MN4321', visitorEntryId: 99102 },
    {
      inAppTitle: 'Unknown vehicle inside',
      inAppBody:
        'The gate reported vehicle {{regNo}} inside without a registration or an open visitor entry.',
    },
    {
      inAppTitle: 'अज्ञात वाहन अंदर',
      inAppBody: 'गेट ने वाहन {{regNo}} को बिना पंजीकरण या खुली विज़िटर एंट्री के अंदर बताया है।',
    },
    { deepLink: '/parking/violations', audience: 'ADMIN' },
  ),
  def(
    NOTIFY.waitlistOffer,
    ['PUSH', 'SMS', 'IN_APP'],
    waitVars,
    waitSample,
    {
      inAppTitle: 'Parking slot {{slotCode}} offered',
      inAppBody: 'Slot {{slotCode}} is offered to {{unitLabel}}. Accept before {{offerExpiresAt}}.',
      pushTitle: 'Parking slot offered',
      pushBody: 'Slot {{slotCode}} is yours if you accept before {{offerExpiresAt}}',
      smsBody:
        'Parking slot {{slotCode}} is offered to {{unitLabel}}. Accept in the app before {{offerExpiresAt}}.',
      smsDltCategory: 'SERVICE_IMPLICIT',
    },
    {
      inAppTitle: 'पार्किंग स्लॉट {{slotCode}} की पेशकश',
      inAppBody: '{{unitLabel}} को स्लॉट {{slotCode}} की पेशकश है। {{offerExpiresAt}} से पहले स्वीकार करें।',
      pushTitle: 'पार्किंग स्लॉट की पेशकश',
      pushBody: 'स्लॉट {{slotCode}}: {{offerExpiresAt}} से पहले स्वीकार करें',
      smsBody:
        '{{unitLabel}} को पार्किंग स्लॉट {{slotCode}} की पेशकश है। {{offerExpiresAt}} से पहले ऐप में स्वीकार करें।',
    },
  ),
  def(
    NOTIFY.waitlistOfferExpiring,
    ['PUSH'],
    waitVars,
    waitSample,
    {
      inAppTitle: 'Slot offer ends soon',
      inAppBody: 'The offer of slot {{slotCode}} ends at {{offerExpiresAt}}.',
      pushTitle: 'Slot offer ends soon',
      pushBody: 'Accept slot {{slotCode}} before {{offerExpiresAt}}',
    },
    {
      inAppTitle: 'स्लॉट पेशकश जल्द समाप्त',
      inAppBody: 'स्लॉट {{slotCode}} की पेशकश {{offerExpiresAt}} को समाप्त होगी।',
      pushTitle: 'स्लॉट पेशकश जल्द समाप्त',
      pushBody: '{{offerExpiresAt}} से पहले स्लॉट {{slotCode}} स्वीकार करें',
    },
  ),
  def(
    NOTIFY.lotteryPending,
    ['IN_APP', 'PUSH'],
    drawVars,
    drawSample,
    {
      inAppTitle: 'Parking lottery {{drawRef}} needs confirmation',
      inAppBody:
        'A lottery for {{slots}} slots and {{entries}} flats was run. A second person must confirm or reject it.',
      pushTitle: 'Parking lottery to confirm',
      pushBody: '{{drawRef}}: {{slots}} slots, {{entries}} flats',
    },
    {
      inAppTitle: 'पार्किंग लॉटरी {{drawRef}} पुष्टि हेतु',
      inAppBody:
        '{{slots}} स्लॉट और {{entries}} फ्लैट के लिए लॉटरी निकाली गई। दूसरे सदस्य को पुष्टि या अस्वीकार करना है।',
      pushTitle: 'पार्किंग लॉटरी पुष्टि',
      pushBody: '{{drawRef}}: {{slots}} स्लॉट, {{entries}} फ्लैट',
    },
    { deepLink: '/parking/waitlist/draws/{{drawKey}}', audience: 'ADMIN' },
  ),
  def(
    NOTIFY.lotteryResult,
    ['IN_APP', 'PUSH', 'EMAIL'],
    drawVars,
    drawSample,
    {
      inAppTitle: 'Parking lottery {{drawRef}}: {{outcome}}',
      inAppBody: 'The parking lottery {{drawRef}} is {{outcome}}. See how it was decided: {{link}}',
      pushTitle: 'Parking lottery result',
      pushBody: '{{drawRef}} is {{outcome}}',
      emailSubject: 'Parking lottery {{drawRef}}: {{outcome}}',
      emailHtml:
        '<p>The parking lottery {{drawRef}} for {{slots}} slots is <b>{{outcome}}</b>.</p><p>The seed, hashes and ranks are published here: <a href="{{link}}">verification record</a>.</p>',
      emailText:
        'The parking lottery {{drawRef}} for {{slots}} slots is {{outcome}}. The seed, hashes and ranks are published here: {{link}}',
    },
    {
      inAppTitle: 'पार्किंग लॉटरी {{drawRef}}: {{outcome}}',
      inAppBody: 'पार्किंग लॉटरी {{drawRef}} {{outcome}} है। निर्णय कैसे हुआ देखें: {{link}}',
      pushTitle: 'पार्किंग लॉटरी परिणाम',
      pushBody: '{{drawRef}} {{outcome}} है',
    },
    { deepLink: '/me/parking/draws/{{drawKey}}' },
  ),
  def(
    NOTIFY.evReadingMissing,
    ['IN_APP'],
    { allotmentId: num(true), slotCode: s(20, true), unitLabel: s(30), month: s(7) },
    { allotmentId: 9101, slotCode: 'EV-01', unitLabel: 'A-1203', month: '2026-10' },
    {
      inAppTitle: 'EV meter reading missing',
      inAppBody:
        'No meter reading for EV slot {{slotCode}} ({{unitLabel}}) for {{month}}. Energy was not billed.',
    },
    {
      inAppTitle: 'ईवी मीटर रीडिंग नहीं',
      inAppBody:
        '{{month}} के लिए ईवी स्लॉट {{slotCode}} ({{unitLabel}}) की मीटर रीडिंग नहीं है। बिल नहीं बना।',
    },
    { deepLink: '/parking/allotments/{{allotmentId}}', audience: 'ADMIN' },
  ),
  def(
    NOTIFY.chargeFailed,
    ['IN_APP'],
    { allotmentId: num(true), slotCode: s(20, true), unitLabel: s(30), month: s(7), errorCode: s(40) },
    { allotmentId: 9101, slotCode: 'B1-045', unitLabel: 'A-1203', month: '2026-11', errorCode: 'NO_BILL_TO' },
    {
      inAppTitle: 'Parking charge not raised',
      inAppBody:
        'The {{month}} parking charge of slot {{slotCode}} ({{unitLabel}}) could not be raised: {{errorCode}}.',
    },
    {
      inAppTitle: 'पार्किंग शुल्क नहीं बना',
      inAppBody:
        '{{month}} का स्लॉट {{slotCode}} ({{unitLabel}}) का पार्किंग शुल्क नहीं बन सका: {{errorCode}}।',
    },
    { deepLink: '/parking/allotments/{{allotmentId}}', audience: 'ADMIN' },
  ),
];

let registered = false;
/** Idempotent: registers the definitions once per process. */
export function registerParkingTemplates(): void {
  if (registered) return;
  registerTemplates(MODULE_NO, PARKING_TEMPLATES);
  registered = true;
}
registerParkingTemplates();
