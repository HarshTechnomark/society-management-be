import request from 'supertest';
import { createApp } from '../../src/app';
import { sequelize, User, UserRecoveryCode } from '../../src/models';
import { setNow } from '../../src/lib/clock';
import { clearInbox, listInbox, type InboxMessage } from '../../src/lib/inbox';
import { configureMemoryQueue, resetQueueState } from '../../src/lib/queue';
import { setRealtimeSink, type RealtimeEvent } from '../../src/lib/realtime';
import { resetRateLimits } from '../../src/middlewares/rateLimit.middleware';
import { setAuthPorts } from '../../src/modules/auth/auth.ports';
import { setAccessPorts } from '../../src/modules/access-control/access-control.ports';
import { flushAcl } from '../../src/modules/access-control/access-control.cache';
import { resetCommunityPorts } from '../../src/modules/community/community.ports';
import { communityNotifyCalls } from '../../src/modules/community/community.notify';
import { setMinResponseMs } from '../../src/modules/auth/auth.util';
import {
  encryptSecret,
  hashPassword,
  newTotpSecret,
  totpCode,
  totpStepAt,
  newRecoveryCode,
  hashRecoveryCode,
  newUlid,
} from '../../src/modules/auth/auth.crypto';
import { resetSystemUserCache } from '../../src/modules/auth/auth.users';
import { now } from '../../src/lib/clock';
import { kv } from '../../src/lib/kv';
import '../../src/modules/auth/auth.templates';

export const app = createApp();

export const ORIGINS = {
  PLATFORM: 'https://platform.societyapp.in',
  ADMIN: 'https://admin.societyapp.in',
  RESIDENT: 'https://my.societyapp.in',
  GATE: 'https://gate.societyapp.in',
  WORK: 'https://work.societyapp.in',
} as const;
export type App = keyof typeof ORIGINS;

export const PASSWORD = 'Demo@Society2026';
export const events: RealtimeEvent[] = [];
export const UA = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36';

/**
 * Empties the tables in order, skipping the ones that are already empty: one cheap EXISTS probe instead of a
 * TRUNCATE or DELETE per table. A test touches a few tables, and every TRUNCATE (drop and re-create of the table)
 * is slow on a busy MySQL server: run for all ~200 tables per test it pushed `beforeEach` past the hook time limit.
 */
async function clearTables(verb: 'TRUNCATE TABLE' | 'DELETE FROM', tables: string[]): Promise<void> {
  const probe = tables.map(t => `EXISTS(SELECT 1 FROM \`${t}\`) AS \`${t}\``).join(', ');
  const [rows] = await sequelize.query(`SELECT ${probe}`);
  const filled = (rows as Record<string, number | string>[])[0]!;
  for (const t of tables) if (Number(filled[t])) await sequelize.query(`${verb} \`${t}\``);
}

/** Resets every piece of state a test can touch. Call from `beforeEach`. */
export async function resetAll(): Promise<void> {
  setNow(null);
  setMinResponseMs(0);
  configureMemoryQueue({ backoffMs: 0 });
  resetQueueState();
  setAuthPorts();
  setAccessPorts();
  resetCommunityPorts();
  communityNotifyCalls.length = 0;
  events.length = 0;
  setRealtimeSink({
    emit: e => events.push(e),
    disconnectSession: sessionId =>
      events.push({ room: 'socket', event: 'disconnect', payload: { sessionId } }),
  });
  await sequelize.query('SET FOREIGN_KEY_CHECKS = 0');
  // module 13: TRUNCATE (posted journals cannot be DELETEd: model hooks and triggers keep them immutable)
  await clearTables('TRUNCATE TABLE', [
    // module 26 (TRUNCATE: self references of comments and the report ledger; `groups` is quoted by clearTables)
    'post_reactions',
    'post_reports',
    'post_comments',
    'event_rsvps',
    'group_members',
    'posts',
    'marketplace_listings',
    'lost_found_items',
    'events',
    'groups',
    // module 25 (user-level, no societyId)
    'resident_preferences',
    // module 24 (TRUNCATE: no paranoid rows; schedules reference saved reports)
    'scheduled_reports',
    'saved_reports',
    'kpi_snapshots',
    // module 23 (TRUNCATE: self references of folders and share certificates; document_versions are append-only through the model)
    'certificate_requests',
    'document_jobs',
    'compliance_occurrences',
    'compliance_items',
    'rule_violations',
    'society_rules',
    'nominations',
    'member_register_entries',
    'share_certificates',
    'document_versions',
    'documents',
    'document_folders',
    // module 22 (TRUNCATE: self references; the delete triggers of poll_votes / election_votes do not fire on TRUNCATE)
    'election_candidates',
    'election_votes',
    'elections',
    'resolutions',
    'poll_votes',
    'poll_options',
    'polls',
    'agenda_items',
    'meeting_attendees',
    'meetings',
    // module 21 (TRUNCATE: self references and cross FKs; society_staff.vendorId references vendors)
    'utility_readings',
    'work_orders',
    'maintenance_schedules',
    'utility_meters',
    'vendor_bills',
    'purchase_order_lines',
    'purchase_orders',
    'assets',
    'vendor_contracts',
    'vendors',
    // module 20 (TRUNCATE: staff_shifts and staff_attendance reference each other)
    'staff_verifications',
    'staff_attendance',
    'staff_shifts',
    'domestic_help_units',
    'domestic_helps',
    'society_staff',
    // module 19 (TRUNCATE: the tables reference each other and module 17's visitor_entries)
    'parking_violations',
    'vehicle_stickers',
    'parking_waitlist',
    'slot_allotments',
    'vehicles',
    'parking_slots',
    // module 27 (TRUNCATE: references module 17's guard_devices)
    'offline_sync_batches',
    // module 17 (TRUNCATE: the tables reference each other)
    'patrol_scans',
    'patrol_rounds',
    'patrol_checkpoints',
    'key_register_entries',
    'access_cards',
    'sos_alerts',
    'security_incidents',
    'deliveries',
    'visitor_entries',
    'visitor_passes',
    'blacklist_entries',
    'visitors',
    'guard_shifts',
    'guard_devices',
    // module 16 (TRUNCATE: the tables reference each other; notification_templates is a platform seed table and is kept)
    'notice_receipts',
    'notices',
    'notifications',
    'inbox_items',
    'notification_preferences',
    'push_subscriptions',
    'emergency_responses',
    'emergency_broadcasts',
    'survey_responses',
    'survey_questions',
    'surveys',
    // module 15 (TRUNCATE: the tables reference each other)
    'ticket_comments',
    'ticket_upvotes',
    'ticket_assignments',
    'tickets',
    'escalation_rules',
    'ticket_categories',
    'sla_policies',
    'bank_statement_lines',
    'bank_statement_imports',
    'settlements',
    'expenses',
    'deposits',
    'balance_history',
    'society_balances',
    'journal_lines',
    'journal_entries',
    'bank_accounts',
    'funds',
    'ledger_accounts',
  ]);
  await clearTables('DELETE FROM', [
    // module 14 (children first)
    'approval_actions',
    'approval_requests',
    'approval_delegations',
    'approval_rules',
    // module 12 (children first)
    'payment_webhook_events',
    'payment_allocations',
    'unit_advances',
    'refunds',
    'payments',
    'payment_orders',
    'autopay_mandates',
    'collection_requests',
    'collections',
    'opening_balances',
    'unit_ledger_entries',
    'invoice_lines',
    'billing_notes',
    'billing_run_items',
    'invoices',
    'billing_runs',
    // module 11.1: late fee policies, rule versions, rules, split rules, charge heads (children first)
    'late_fee_policies',
    'billing_rule_versions',
    'billing_rules',
    'bill_split_rules',
    'charge_heads',
    'committee_terms',
    'emergency_profiles',
    'pets',
    'resident_documents',
    'move_requests',
    'renovation_permits',
    'join_requests',
    'unit_residents',
    'ownership_transfers',
    'tenancies',
    'residents',
    'units',
    'location_nodes',
    'buildings',
    'society_settings',
    'onboarding_steps',
    'holidays',
    'platform_ticket_messages',
    'platform_tickets',
    'platform_notifications',
    'incidents',
    'service_providers',
    'platform_settings',
    'dunning_events',
    'platform_credits',
    'platform_payments',
    'platform_invoice_lines',
    'platform_invoices',
    'number_sequences',
    'data_exports',
    'society_notes',
    'support_access_grants',
    'society_lifecycle_events',
    'usage_counters',
    'feature_flag_overrides',
    'entitlement_overrides',
    'subscription_addons',
    'subscriptions',
    'idempotency_keys',
    'member_grants',
    'society_members',
    'invitations',
    'role_permissions',
    'roles',
    'societies',
    'organizations',
    'auth_lockouts',
    'user_recovery_codes',
    'user_passkeys',
    'auth_tokens',
    'auth_otps',
    'sessions',
    'users',
    'audit_logs',
  ]);
  await sequelize.query('SET FOREIGN_KEY_CHECKS = 1');
  resetSystemUserCache();
  await resetRateLimits();
  await flushAcl();
  await clearInbox();
  // module 07 caches: settings, dashboard, status page, dismissals and fan-out marks, request metrics, provider day counters
  for (const prefix of ['ps:', 'pd:', 'status:', 'pn:', 'm:', 'ph:', 'pfa:', 'ss:', 'res:'])
    await kv()
      .cacheDelPrefix(prefix)
      .catch(() => undefined);
}

export interface TestUser {
  id: number;
  mobile: string;
  email: string | null;
  totpSecret: string | null;
  recoveryCodes: string[];
}

/** Module 03 added the foreign key users.platformRoleId -> roles.id: older tests need real platform role rows for the ids they use. */
export async function ensurePlatformRoles(ids: number[]): Promise<void> {
  for (const id of ids)
    await sequelize.query(
      `INSERT IGNORE INTO roles (id, societyId, scope, \`key\`, name, isSystem, requiresMfa, consumesSeat, version, createdAt, updatedAt)
       VALUES (:id, NULL, 'platform', :key, :name, 1, 1, 0, 1, NOW(3), NOW(3))`,
      { replacements: { id, key: `test_platform_${id}`, name: `Test platform ${id}` } },
    );
}

let counter = 0;
export async function makeUser(
  o: {
    mobile?: string;
    email?: string | null;
    name?: string | null;
    status?: string;
    password?: string | null;
    mfa?: boolean;
    platformRoleId?: number | null;
    emailVerified?: boolean;
  } = {},
): Promise<TestUser> {
  counter += 1;
  const mobile = o.mobile ?? `98${String(10000000 + counter).padStart(8, '0')}`;
  const email = o.email === undefined ? `user${counter}@example.in` : o.email;
  const secret = o.mfa ? newTotpSecret() : null;
  const t = now();
  if (o.platformRoleId) await ensurePlatformRoles([o.platformRoleId]);
  const u = await User.create({
    mobile,
    email,
    emailVerifiedAt: email && o.emailVerified !== false ? t : null,
    mobileVerifiedAt: t,
    name: o.name === undefined ? 'Test User' : o.name,
    status: (o.status ?? 'ACTIVE') as never,
    passwordHash: o.password === null ? null : await hashPassword(o.password ?? PASSWORD),
    passwordChangedAt: t,
    totpSecretEnc: secret ? encryptSecret(secret) : null,
    mfaEnabledAt: secret ? t : null,
    platformRoleId: o.platformRoleId ?? null,
    deletionScheduledFor: o.status === 'PENDING_DELETION' ? new Date(t.getTime() + 30 * 86_400_000) : null,
  } as never);
  const recoveryCodes: string[] = [];
  if (secret) {
    const batch = newUlid(t.getTime());
    for (let i = 0; i < 3; i++) {
      const c = newRecoveryCode();
      recoveryCodes.push(c);
      await UserRecoveryCode.create({
        userId: u.id!,
        batchId: batch,
        codeHash: hashRecoveryCode(u.id!, c),
        usedAt: null,
        usedSessionId: null,
      });
    }
  }
  return { id: u.id!, mobile, email, totpSecret: secret, recoveryCodes };
}

export type Cookies = Record<string, string>;

export function cookiesFrom(res: request.Response, into: Cookies = {}): Cookies {
  const raw = res.headers['set-cookie'] as unknown as string[] | undefined;
  for (const line of raw ?? []) {
    const [pair, ...attrs] = line.split(';');
    const i = pair.indexOf('=');
    const name = pair.slice(0, i).trim();
    const value = pair.slice(i + 1).trim();
    const cleared = attrs.some(a => /max-age=0/i.test(a)) || value === '';
    if (cleared) delete into[name];
    else into[name] = value;
  }
  return into;
}

export const cookieHeader = (c: Cookies): string =>
  Object.entries(c)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');

type Method = 'get' | 'post' | 'patch' | 'put' | 'delete';
export interface CallOpts {
  app?: App;
  cookies?: Cookies;
  csrf?: boolean | string;
  origin?: string | null;
  headers?: Record<string, string>;
  ip?: string;
  query?: Record<string, string>;
}

export function call(method: Method, path: string, body?: unknown, o: CallOpts = {}): request.Test {
  const appName = o.app ?? 'ADMIN';
  let r = request(app)[method](`/api/v1${path}`).set('User-Agent', UA);
  const origin = o.origin === undefined ? ORIGINS[appName] : o.origin;
  if (origin) r = r.set('Origin', origin);
  if (o.cookies && Object.keys(o.cookies).length) r = r.set('Cookie', cookieHeader(o.cookies));
  const csrf = o.csrf === undefined ? true : o.csrf;
  if (csrf && o.cookies?.sa_csrf)
    r = r.set('X-CSRF-Token', typeof csrf === 'string' ? csrf : o.cookies.sa_csrf);
  if (o.ip) r = r.set('X-Forwarded-For', o.ip);
  for (const [k, v] of Object.entries(o.headers ?? {})) r = r.set(k, v);
  if (o.query) r = r.query(o.query);
  if (body !== undefined && method !== 'get') r = r.send(body as object);
  return r;
}
export const post = (path: string, body: unknown, o?: CallOpts) => call('post', path, body, o);
export const get = (path: string, o?: CallOpts) => call('get', path, undefined, o);

/** Latest SMS code sent to a mobile, read from the dev inbox. */
export async function lastOtp(mobile: string): Promise<string> {
  const m = (await listInbox()).find(x => x.channel === 'SMS' && x.to === mobile);
  const code = m?.body.match(/^(\d{6}) is your/)?.[1];
  if (!code) throw new Error(`no OTP for ${mobile}`);
  return code;
}
export const inboxFor = async (to: string): Promise<InboxMessage[]> =>
  (await listInbox()).filter(m => m.to === to);

export async function sendOtp(mobile: string, o: CallOpts = {}) {
  return post('/auth/otp/send', { mobile }, o);
}

/** OTP send and verify; returns the verify response and the cookies it set. */
export async function otpSignIn(
  mobile: string,
  o: CallOpts = {},
): Promise<{ res: request.Response; cookies: Cookies }> {
  const s = await sendOtp(mobile, o);
  if (s.status !== 202) throw new Error(`send failed ${s.status} ${JSON.stringify(s.body)}`);
  const code = await lastOtp(mobile);
  const res = await post('/auth/otp/verify', { challengeId: s.body.data.challengeId, code }, o);
  return { res, cookies: cookiesFrom(res, { ...(o.cookies ?? {}) }) };
}

export const totpNow = (secret: string, stepOffset = 0): string =>
  totpCode(secret, totpStepAt(now().getTime()) + stepOffset);

/** Full sign-in for a user who may have MFA on: OTP, then TOTP when asked. */
export async function fullSignIn(u: TestUser, appName: App = 'ADMIN'): Promise<Cookies> {
  const o = { app: appName };
  const { res, cookies } = await otpSignIn(u.mobile, o);
  if (res.body.data?.status === 'SIGNED_IN') return cookies;
  if (res.body.data?.status !== 'MFA_REQUIRED') throw new Error(`unexpected ${JSON.stringify(res.body)}`);
  const v = await post(
    '/auth/mfa/verify',
    { challengeToken: res.body.data.challengeToken, method: 'TOTP', code: totpNow(u.totpSecret!) },
    { ...o, cookies },
  );
  if (v.status !== 200) throw new Error(`mfa failed ${JSON.stringify(v.body)}`);
  return cookiesFrom(v, cookies);
}

export const noMembershipsFor = () => undefined;
