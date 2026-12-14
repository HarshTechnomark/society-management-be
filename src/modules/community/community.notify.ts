import type { Transaction } from 'sequelize';
import { notify } from '../communication/communication.public';
import type { Recipient } from '../communication/communication.types';
import { logger } from '../../lib/logger';
import type { CommunityTemplateKey } from './community.constants';
import { notifyWords } from './community.notify.words';

/**
 * Notifications of module 26 (10): module 16 `notify()` AFTER commit; a failure is logged and never undoes the write. Templates are
 * registered by part C (`community.notify.templates.ts`); until then `notify` answers TEMPLATE_NOT_FOUND, which is logged here, so parts
 * A and B test their sends through `communityNotifyCalls` (every call is recorded, also when module 16 refuses it).
 * Data never carries post or comment text beyond the template's `excerpt` (60 characters) and never a phone number, except
 * `buyerMobile` of `community.listing_interest` when the buyer chose to share it (BR-26-47).
 */
export interface CommunityNotifyCall {
  templateKey: CommunityTemplateKey;
  recipients: Recipient[];
  data: Record<string, unknown>;
  societyId: number;
  dedupeKey?: string;
}
export const communityNotifyCalls: CommunityNotifyCall[] = [];

export async function sendCommunityNotification(c: CommunityNotifyCall): Promise<void> {
  communityNotifyCalls.push(c);
  if (!c.recipients.length) return;
  try {
    // plain words for enum values, 12-hour times, "1 person", no "Fee ₹0" (community.notify.words.ts); the recorded call keeps the raw data
    await notify(c.templateKey, c.recipients, notifyWords(c.templateKey, c.data), {
      societyId: c.societyId,
      ...(c.dedupeKey ? { dedupeKey: c.dedupeKey } : {}),
    });
  } catch (err) {
    logger.error({ err, templateKey: c.templateKey }, 'community notify failed');
  }
}

/** Queue a notification for after the commit of `t` (or send now without a transaction). */
export function notifyAfterCommit(t: Transaction | null | undefined, c: CommunityNotifyCall): void {
  if (t) t.afterCommit(() => sendCommunityNotification(c));
  else void sendCommunityNotification(c);
}

/** BR-26-62 helpers: recipients by permission (moderators) for module 16. */
export const toPermission = (permission: string): Recipient => ({ permission });
export const toUsers = (userIds: readonly number[]): Recipient[] =>
  [...new Set(userIds)].map(id => Number(id));
