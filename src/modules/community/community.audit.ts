import type { Transaction } from 'sequelize';
import { audit } from '../../utils/audit';
import type { Ctx } from '../../types/context';
import { societyIdOf } from './community.access';

/**
 * Audit of module 26 (9.3, 13.2), in the SAME transaction as the change. Text of posts, comments, listings, captions and messages is never
 * stored: every text field below in `before` / `after` is replaced by `<field>Length` (its length). Photos stay as file ids. Moderator
 * notes and reasons (5–300) go in `reason`, which IS stored (13.2). `entityLabel` is never a user text.
 */
export const TEXT_FIELDS = [
  'body',
  'description',
  'details',
  'message',
  'caption',
  'requestMessage',
  'counterpartyMessage',
  'verificationNote',
  'note',
  'text',
  'excerpt',
  'preview',
] as const;
/** Titles are user text too for listings and lost and found items (13.2 "listing text"); event and group names are kept. */
const TITLE_REDACTED = new Set(['marketplace_listing', 'lost_found_item']);

export function redactCommunityText(value: unknown, entityType?: string): unknown {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(v => redactCommunityText(v, entityType));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const isText =
      (TEXT_FIELDS as readonly string[]).includes(k) ||
      (k === 'title' && TITLE_REDACTED.has(entityType ?? ''));
    if (isText) out[`${k}Length`] = typeof v === 'string' ? v.length : v === null ? null : 0;
    else out[k] = v && typeof v === 'object' && !(v instanceof Date) ? redactCommunityText(v, entityType) : v;
  }
  return out;
}

export interface CommunityAuditInput {
  action: string;
  entityType: string;
  entityId: number;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
  /** Moderator note or reason (stored, 13.2); never post or message text. */
  reason?: string | null;
  /** Jobs and the report-threshold hide: actor `system` (9.3). */
  system?: boolean;
}

export async function communityAudit(ctx: Ctx, i: CommunityAuditInput, t: Transaction): Promise<void> {
  await audit(
    ctx,
    {
      action: i.action,
      entityType: i.entityType,
      entityId: i.entityId,
      societyId: societyIdOf(ctx),
      before: i.before === undefined ? undefined : redactCommunityText(i.before, i.entityType),
      after: i.after === undefined ? undefined : redactCommunityText(i.after, i.entityType),
      reason: i.reason ?? null,
      ...(i.system ? { actor: { userId: null, name: 'System', role: 'system' } } : {}),
    },
    t,
  );
}
