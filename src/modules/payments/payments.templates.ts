import { registerTemplates, type NotifyChannel, type Template } from '../../lib/notify';
import { formatRupees } from '../../lib/money';

/**
 * Section 10 templates of module 12 not covered by `payments.online.templates.ts` (part 12.1). They were never registered, so module 16
 * answered `TEMPLATE_NOT_FOUND` (404) to every receipt, cheque, refund, mandate and collection notice. Legacy stand-ins like the other
 * modules 01 to 15: module 16 builds the inbox item and the push from the e-mail subject and text, the SMS and WhatsApp from `sms`.
 * T in section 10 = `critical` (transactional, still sent while the society is suspended); `[]` = in-app only.
 */
const t = (channels: NotifyChannel[], render: Template['render'], critical = false): Template => ({
  channels,
  critical,
  render,
});
const rs = (paise: unknown) => formatRupees(Number(paise ?? 0));
const msg = (title: string, body: string) => ({ sms: body, email: { subject: title, text: body } });

registerTemplates({
  'payments.receipt_issued': t(
    ['PUSH', 'EMAIL', 'WHATSAPP'],
    d =>
      msg(
        `Receipt ${d.receiptNo ?? ''}`.trim(),
        `We received ${rs(d.amountPaise)}${d.receiptNo ? `. Receipt ${d.receiptNo}` : ''}. Open the Pay tab to download it.`,
      ),
    true,
  ),
  'payments.offline_rejected': t(['PUSH'], d =>
    msg(
      'Payment entry rejected',
      `The payment entry of ${rs(d.amountPaise)} was rejected${d.reason ? `: ${d.reason}` : ''}.`,
    ),
  ),
  'payments.cheque_received': t(
    ['SMS'],
    d =>
      msg(
        'Cheque received',
        `Cheque ${d.chequeNo ?? ''} of ${rs(d.amountPaise)} was received. It counts once it clears.`,
      ),
    true,
  ),
  'payments.cheque_bounced': t(
    ['PUSH', 'EMAIL', 'SMS'],
    d =>
      msg(
        'Cheque bounced',
        `Cheque ${d.chequeNo ?? ''} of ${rs(d.amountPaise)} bounced${d.reason ? ` (${d.reason})` : ''}. The dues are open again.`,
      ),
    true,
  ),
  'payments.payment_reversed': t(
    ['PUSH', 'EMAIL'],
    d =>
      msg(
        'Payment reversed',
        `Payment ${d.receiptNo ?? ''} of ${rs(d.amountPaise)} was reversed. The dues it paid are open again.`,
      ),
    true,
  ),
  'payments.refund_processed': t(
    ['PUSH', 'EMAIL'],
    d =>
      msg(
        'Refund processed',
        `A refund of ${rs(d.amountPaise)}${d.refundNo ? ` (${d.refundNo})` : ''} was processed.`,
      ),
    true,
  ),
  'payments.refund_failed': t(['EMAIL'], d =>
    msg(
      'Refund failed',
      `A refund of ${rs(d.amountPaise)} failed${d.reason ? `: ${d.reason}` : ''}. Open Money, Refunds.`,
    ),
  ),
  'payments.mandate_activated': t(['PUSH', 'EMAIL'], () =>
    msg('Autopay is on', 'Your autopay mandate is active. Dues will be paid on the debit day.'),
  ),
  'payments.mandate_predebit': t(
    ['PUSH', 'SMS', 'WHATSAPP', 'EMAIL'],
    d =>
      msg(
        'Autopay debit coming up',
        `Autopay will debit ${d.amount ?? rs(d.amountPaise)} on ${d.debitOn ?? 'the debit day'} (limit ${rs(d.capPaise)}).`,
      ),
    true,
  ),
  'payments.mandate_debit_failed': t(
    ['PUSH', 'WHATSAPP'],
    d =>
      msg(
        'Autopay debit failed',
        d.paused
          ? 'The autopay debit failed again, so autopay is paused. Pay from the Pay tab.'
          : 'The autopay debit failed. Pay from the Pay tab or wait for the next try.',
      ),
    true,
  ),
  'payments.mandate_skipped': t(['PUSH', 'WHATSAPP'], d =>
    msg(
      'Autopay skipped',
      `Dues of ${d.amount ?? rs(d.amountPaise)} are above your autopay limit of ${rs(d.capPaise)}. Pay them from the Pay tab.`,
    ),
  ),
  'payments.mandate_cancelled': t(['PUSH', 'EMAIL'], d =>
    msg('Autopay cancelled', `Your autopay mandate was cancelled${d.reason ? `: ${d.reason}` : ''}.`),
  ),
  'payments.cheque_deposit_due': t([], d =>
    msg(
      'Cheques to deposit',
      `${d.count ?? 'Some'} cheque(s) of ${rs(d.totalPaise)} are waiting to be deposited.`,
    ),
  ),
  'payments.treasurer_alert': t(['PUSH'], d =>
    msg(
      'Payment received',
      `A payment of ${rs(d.amountPaise)}${d.receiptNo ? ` (${d.receiptNo})` : ''} was received.`,
    ),
  ),
  'collections.published': t(['PUSH', 'WHATSAPP'], d =>
    msg('New collection', `${d.title}${d.dueDate ? `: please pay by ${d.dueDate}` : ''}. Open the Pay tab.`),
  ),
  'collections.reminder': t(['PUSH', 'WHATSAPP'], d =>
    msg(
      'Collection reminder',
      `${d.title} is still open${d.dueDate ? `, due ${d.dueDate}` : ''}. Open the Pay tab.`,
    ),
  ),
  'collections.closed': t([], d => msg('Collection closed', `${d.title} is closed.`)),
  'collections.cancelled': t(['PUSH'], d =>
    msg('Collection cancelled', `${d.title} was cancelled${d.reason ? `: ${d.reason}` : ''}.`),
  ),
});
