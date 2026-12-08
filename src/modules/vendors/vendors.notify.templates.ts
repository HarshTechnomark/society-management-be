import { registerTemplates, type TemplateDefinition } from '../communication/communication.public';
import type { Channel, DeliveryClass } from '../communication/communication.constants';
import type { ChannelTexts, VariablesSchema } from '../communication/communication.types';
import { MODULE_NO, NOTIFY, type VendorsTemplateKey } from './vendors.constants';

/**
 * Section 10: the 17 `vendors.*` templates, registered in module 16's registry (module key `21`) when this file is imported. They replace the
 * metadata entries of `communication.registry.future.ts` (same keys, category SYSTEM, same default channels). English and Hindi texts.
 * Deviations: `vendors.bank_details_changed` is delivery class SECURITY (section 10: "security, ignores quiet hours"); `vendors.work_order_assigned`
 * defaults to IN_APP + PUSH and allows SMS, which part 21.4 adds for P1 (`channels` option). Data never carries bank numbers, PAN or phones.
 */
const s = (maxLength = 120, required = false) => ({ type: 'string' as const, required, maxLength });
const money = (required = false) => ({ type: 'money' as const, required });
const date = (required = false) => ({ type: 'date' as const, required });
const num = (required = false) => ({ type: 'number' as const, required });

function def(
  key: VendorsTemplateKey,
  defaultChannels: Channel[],
  variables: VariablesSchema,
  sample: Record<string, unknown>,
  en: ChannelTexts,
  hi: ChannelTexts,
  o: { deliveryClass?: DeliveryClass; deepLink?: string; extraChannels?: Channel[] } = {},
): TemplateDefinition {
  const deliveryClass = o.deliveryClass ?? 'STANDARD';
  const allowed = new Set<Channel>([...defaultChannels, 'IN_APP', ...(o.extraChannels ?? [])]);
  // Module 16 section 10.2: SAFETY and TRANSACTIONAL keys also allow SMS as a fallback channel
  if (deliveryClass === 'SAFETY' || deliveryClass === 'TRANSACTIONAL') allowed.add('SMS');
  return {
    key,
    scope: 'SOCIETY',
    category: 'SYSTEM',
    deliveryClass,
    defaultChannels,
    allowedChannels: [...allowed],
    variables,
    sample,
    countsTowardLimit: deliveryClass === 'STANDARD',
    sendWhenClosed: false,
    deepLink: o.deepLink ?? '/vendors',
    text: { 'en-IN': en, 'hi-IN': hi },
  };
}

const vendorName = s(200, true);
const woVars: VariablesSchema = {
  workOrderNo: s(30, true),
  title: s(150, true),
  dueAt: s(40),
  priority: s(2),
};
const woSample = {
  workOrderNo: 'WO/2026-27/000120',
  title: 'Lift 2 stopped',
  dueAt: '02 Nov, 18:00',
  priority: 'P1',
};
const woLink = '/vendors/work-orders';

export const VENDORS_TEMPLATES: TemplateDefinition[] = [
  def(
    NOTIFY.bankChanged,
    ['IN_APP', 'PUSH', 'EMAIL'],
    { vendorName, vendorCode: s(20, true), maskedAccount: s(20), requestedBy: s(120) },
    {
      vendorName: 'Shree Ganesh Lift Services Pvt Ltd',
      vendorCode: 'VEN-0001',
      maskedAccount: 'XXXXXX9930',
      requestedBy: 'R. Mehta',
    },
    {
      inAppTitle: 'Vendor bank details changed',
      inAppBody:
        '{{requestedBy}} changed the bank account of {{vendorName}} ({{vendorCode}}) to {{maskedAccount}}. It needs verification.',
      pushTitle: 'Vendor bank details changed',
      pushBody: '{{vendorCode}}: new account {{maskedAccount}} awaits verification',
      emailSubject: 'Bank details changed for {{vendorName}}',
      emailHtml:
        '<p>{{requestedBy}} changed the bank account of <b>{{vendorName}}</b> ({{vendorCode}}) to {{maskedAccount}}.</p><p>Verify the change in the app before any payment. If you did not expect this, check with the office.</p>',
      emailText:
        '{{requestedBy}} changed the bank account of {{vendorName}} ({{vendorCode}}) to {{maskedAccount}}. Verify it in the app before any payment.',
    },
    {
      inAppTitle: 'वेंडर बैंक विवरण बदला',
      inAppBody:
        '{{requestedBy}} ने {{vendorName}} ({{vendorCode}}) का बैंक खाता {{maskedAccount}} किया। सत्यापन बाकी है।',
      pushTitle: 'वेंडर बैंक विवरण बदला',
      pushBody: '{{vendorCode}}: नया खाता {{maskedAccount}} सत्यापन के लिए',
    },
    { deliveryClass: 'SECURITY', deepLink: '/vendors/list' },
  ),
  def(
    NOTIFY.bankDecided,
    ['IN_APP', 'EMAIL'],
    { vendorName, decision: s(10, true), reason: s(500) },
    { vendorName: 'Aqua Pumps and Engineers', decision: 'verified', reason: '' },
    {
      inAppTitle: 'Bank details {{decision}}',
      inAppBody: 'The bank details you entered for {{vendorName}} were {{decision}}. {{reason}}',
      emailSubject: 'Bank details {{decision}}: {{vendorName}}',
      emailText: 'The bank details you entered for {{vendorName}} were {{decision}}. {{reason}}',
    },
    {
      inAppTitle: 'बैंक विवरण {{decision}}',
      inAppBody: '{{vendorName}} के लिए आपके दर्ज बैंक विवरण {{decision}} हुए। {{reason}}',
    },
    { deepLink: '/vendors/list' },
  ),
  def(
    NOTIFY.kycExpiring,
    ['IN_APP', 'EMAIL'],
    { vendorName, docType: s(40, true), validUntil: date(true), days: num() },
    {
      vendorName: 'Shree Ganesh Lift Services Pvt Ltd',
      docType: 'INSURANCE',
      validUntil: '2026-12-31',
      days: 30,
    },
    {
      inAppTitle: 'Vendor document expiring',
      inAppBody: '{{docType}} of {{vendorName}} is valid until {{validUntil}} ({{days}} days left).',
      emailSubject: 'Document expiring: {{vendorName}}',
      emailText:
        '{{docType}} of {{vendorName}} is valid until {{validUntil}}. Ask the vendor for a renewed copy.',
    },
    {
      inAppTitle: 'वेंडर दस्तावेज़ की अवधि समाप्त',
      inAppBody: '{{vendorName}} का {{docType}} {{validUntil}} तक मान्य है ({{days}} दिन बाकी)।',
    },
    { deepLink: '/vendors/list' },
  ),
  def(
    NOTIFY.contractExpiring,
    ['IN_APP', 'EMAIL'],
    { vendorName, title: s(150, true), endDate: date(true), days: num(true) },
    {
      vendorName: 'Shree Ganesh Lift Services Pvt Ltd',
      title: 'Lift AMC 2026-27',
      endDate: '2027-03-31',
      days: 30,
    },
    {
      inAppTitle: 'Contract ends in {{days}} days',
      inAppBody: '"{{title}}" with {{vendorName}} ends on {{endDate}}. Renew or plan a replacement.',
      emailSubject: 'Contract ending: {{title}}',
      emailText:
        '"{{title}}" with {{vendorName}} ends on {{endDate}} ({{days}} days). Renew it or plan a replacement.',
    },
    {
      inAppTitle: 'अनुबंध {{days}} दिन में समाप्त',
      inAppBody: '{{vendorName}} के साथ "{{title}}" {{endDate}} को समाप्त होगा।',
    },
    { deepLink: '/vendors/contracts' },
  ),
  def(
    NOTIFY.contractExpired,
    ['IN_APP', 'EMAIL'],
    { vendorName, title: s(150, true), endDate: date(true) },
    { vendorName: 'Shree Ganesh Lift Services Pvt Ltd', title: 'Lift AMC 2025-26', endDate: '2026-03-31' },
    {
      inAppTitle: 'Contract expired',
      inAppBody: '"{{title}}" with {{vendorName}} expired on {{endDate}}.',
      emailSubject: 'Contract expired: {{title}}',
      emailText: '"{{title}}" with {{vendorName}} expired on {{endDate}}.',
    },
    {
      inAppTitle: 'अनुबंध समाप्त',
      inAppBody: '{{vendorName}} के साथ "{{title}}" {{endDate}} को समाप्त हो गया।',
    },
    { deepLink: '/vendors/contracts' },
  ),
  def(
    NOTIFY.warrantyExpiring,
    ['IN_APP'],
    { assetCode: s(20, true), assetName: s(120, true), warrantyUntil: date(true) },
    { assetCode: 'DG-001', assetName: 'DG set 250 kVA', warrantyUntil: '2026-12-15' },
    {
      inAppTitle: 'Warranty ending',
      inAppBody: 'Warranty of {{assetName}} ({{assetCode}}) ends on {{warrantyUntil}}.',
    },
    {
      inAppTitle: 'वारंटी समाप्त हो रही है',
      inAppBody: '{{assetName}} ({{assetCode}}) की वारंटी {{warrantyUntil}} को समाप्त होगी।',
    },
    { deepLink: '/vendors/assets' },
  ),
  def(
    NOTIFY.poIssued,
    ['IN_APP', 'PUSH', 'EMAIL'],
    { societyName: s(200, true), poNumber: s(30, true), title: s(150, true), totalPaise: money(true) },
    {
      societyName: 'Sky Heights CHS',
      poNumber: 'PO/2026-27/000042',
      title: 'Pump seal replacement',
      totalPaise: 2419000,
    },
    {
      inAppTitle: 'New purchase order {{poNumber}}',
      inAppBody: '{{societyName}} issued {{poNumber}} "{{title}}" for {{totalPaise}}.',
      pushTitle: 'New purchase order',
      pushBody: '{{poNumber}} from {{societyName}}',
      emailSubject: 'Purchase order {{poNumber}} from {{societyName}}',
      emailText:
        '{{societyName}} issued purchase order {{poNumber}} "{{title}}" for {{totalPaise}}. Open the app to view it.',
    },
    {
      inAppTitle: 'नया खरीद आदेश {{poNumber}}',
      inAppBody: '{{societyName}} ने {{poNumber}} "{{title}}" {{totalPaise}} का जारी किया।',
    },
    { deepLink: '/work/purchase-orders' },
  ),
  def(
    NOTIFY.billCancelled,
    ['IN_APP'],
    { vendorName, vendorInvoiceNo: s(40, true), reason: s(500) },
    { vendorName: 'Aqua Pumps and Engineers', vendorInvoiceNo: 'APE/2211', reason: 'Duplicate entry' },
    {
      inAppTitle: 'Bill cancelled',
      inAppBody: 'Bill {{vendorInvoiceNo}} of {{vendorName}} was cancelled. {{reason}}',
    },
    {
      inAppTitle: 'बिल रद्द',
      inAppBody: '{{vendorName}} का बिल {{vendorInvoiceNo}} रद्द किया गया। {{reason}}',
    },
    { deepLink: '/vendors/bills' },
  ),
  def(
    NOTIFY.billPaymentRecorded,
    ['IN_APP', 'PUSH'],
    { societyName: s(200, true), vendorInvoiceNo: s(40, true), amountPaise: money(true) },
    { societyName: 'Sky Heights CHS', vendorInvoiceNo: 'SGL/1187', amountPaise: 1664000 },
    {
      inAppTitle: 'Payment recorded',
      inAppBody:
        '{{societyName}} recorded a payment of {{amountPaise}} against your invoice {{vendorInvoiceNo}}.',
      pushTitle: 'Payment recorded',
      pushBody: '{{amountPaise}} for {{vendorInvoiceNo}}',
    },
    {
      inAppTitle: 'भुगतान दर्ज',
      inAppBody: '{{societyName}} ने आपके बिल {{vendorInvoiceNo}} पर {{amountPaise}} का भुगतान दर्ज किया।',
    },
    { deepLink: '/work' },
  ),
  def(
    NOTIFY.woAssigned,
    ['IN_APP', 'PUSH'],
    woVars,
    woSample,
    {
      inAppTitle: 'New job {{workOrderNo}}',
      inAppBody: '{{title}} ({{priority}}), due {{dueAt}}.',
      pushTitle: 'New job assigned',
      pushBody: '{{priority}} {{title}}, due {{dueAt}}',
      smsBody: 'New job {{workOrderNo}}: {{title}}, due {{dueAt}}. Open the app.',
    },
    {
      inAppTitle: 'नया काम {{workOrderNo}}',
      inAppBody: '{{title}} ({{priority}}), {{dueAt}} तक।',
      pushTitle: 'नया काम सौंपा गया',
      pushBody: '{{priority}} {{title}}, {{dueAt}} तक',
    },
    { deepLink: '/work', extraChannels: ['SMS'] },
  ),
  def(
    NOTIFY.woUnassigned,
    ['IN_APP', 'PUSH'],
    { workOrderNo: s(30, true), title: s(150, true) },
    { workOrderNo: 'WO/2026-27/000120', title: 'Lift 2 stopped' },
    {
      inAppTitle: 'Job reassigned',
      inAppBody: '{{workOrderNo}} "{{title}}" is no longer assigned to you.',
      pushTitle: 'Job reassigned',
      pushBody: '{{workOrderNo}} is no longer yours',
    },
    { inAppTitle: 'काम हटाया गया', inAppBody: '{{workOrderNo}} "{{title}}" अब आपको सौंपा नहीं है।' },
    { deepLink: '/work' },
  ),
  def(
    NOTIFY.woOverdue,
    ['IN_APP', 'PUSH'],
    woVars,
    woSample,
    {
      inAppTitle: 'Job overdue: {{workOrderNo}}',
      inAppBody: '{{title}} was due {{dueAt}} and is not done yet.',
      pushTitle: 'Job overdue',
      pushBody: '{{workOrderNo}} {{title}} was due {{dueAt}}',
    },
    {
      inAppTitle: 'काम में देरी: {{workOrderNo}}',
      inAppBody: '{{title}} {{dueAt}} तक होना था, अभी बाकी है।',
    },
    { deepLink: woLink },
  ),
  def(
    NOTIFY.woCompleted,
    ['IN_APP', 'PUSH'],
    { workOrderNo: s(30, true), title: s(150, true), completedBy: s(120) },
    { workOrderNo: 'WO/2026-27/000120', title: 'Lift 2 stopped', completedBy: 'Imran Shaikh' },
    {
      inAppTitle: 'Job completed: {{workOrderNo}}',
      inAppBody: '{{completedBy}} completed "{{title}}". Review and sign off.',
      pushTitle: 'Job completed',
      pushBody: '{{workOrderNo}} {{title}}',
    },
    {
      inAppTitle: 'काम पूरा: {{workOrderNo}}',
      inAppBody: '{{completedBy}} ने "{{title}}" पूरा किया। जांच कर मंज़ूरी दें।',
    },
    { deepLink: woLink },
  ),
  def(
    NOTIFY.woReopened,
    ['IN_APP', 'PUSH'],
    { workOrderNo: s(30, true), title: s(150, true), reason: s(500) },
    { workOrderNo: 'WO/2026-27/000120', title: 'Lift 2 stopped', reason: 'Door sensor still faulty' },
    {
      inAppTitle: 'Job reopened: {{workOrderNo}}',
      inAppBody: '"{{title}}" was reopened. {{reason}}',
      pushTitle: 'Job reopened',
      pushBody: '{{workOrderNo}}: {{reason}}',
    },
    { inAppTitle: 'काम फिर से खुला: {{workOrderNo}}', inAppBody: '"{{title}}" फिर से खोला गया। {{reason}}' },
    { deepLink: '/work' },
  ),
  def(
    NOTIFY.woChecklistFailed,
    ['IN_APP', 'PUSH'],
    { workOrderNo: s(30, true), assetCode: s(20, true), assetName: s(120, true) },
    { workOrderNo: 'WO/2026-27/000131', assetCode: 'FIRE-001', assetName: 'Fire pump' },
    {
      inAppTitle: 'Checklist failed on {{assetCode}}',
      inAppBody: 'The inspection of {{assetName}} ({{workOrderNo}}) failed. Act now.',
      pushTitle: 'Critical asset checklist failed',
      pushBody: '{{assetName}}: {{workOrderNo}}',
    },
    {
      inAppTitle: '{{assetCode}} की जांच विफल',
      inAppBody: '{{assetName}} ({{workOrderNo}}) की जांच विफल रही। तुरंत कार्रवाई करें।',
    },
    { deliveryClass: 'TRANSACTIONAL', deepLink: woLink },
  ),
  def(
    NOTIFY.readingsFlagged,
    ['IN_APP'],
    { high: num(true), zero: num(true) },
    { high: 3, zero: 1 },
    {
      inAppTitle: 'Meter readings to check',
      inAppBody: '{{high}} high and {{zero}} zero readings are waiting for approval.',
    },
    {
      inAppTitle: 'मीटर रीडिंग जांचें',
      inAppBody: '{{high}} अधिक और {{zero}} शून्य रीडिंग मंज़ूरी के लिए बाकी हैं।',
    },
    { deepLink: '/vendors/meters' },
  ),
  def(
    NOTIFY.qrSheetReady,
    ['IN_APP'],
    { count: num(true) },
    { count: 24 },
    {
      inAppTitle: 'QR tags ready',
      inAppBody: 'The QR sheet for {{count}} assets is ready. Open the app to download it.',
    },
    {
      inAppTitle: 'QR टैग तैयार',
      inAppBody: '{{count}} संपत्तियों की QR शीट तैयार है। डाउनलोड करने के लिए ऐप खोलें।',
    },
    { deepLink: '/vendors/assets' },
  ),
];

let registered = false;
/** Idempotent: registers the definitions once per process. */
export function registerVendorsTemplates(): void {
  if (registered) return;
  registerTemplates(MODULE_NO, VENDORS_TEMPLATES);
  registered = true;
}
registerVendorsTemplates();
