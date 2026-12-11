import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, InboxItem, ResidentPreference, closeDb, sequelize } from '../../../src/models';
import { advance } from '../../../src/lib/clock';
import { drainQueues } from '../../../src/lib/queue';
import { setRealtimeSink } from '../../../src/lib/realtime';
import { placeholderFiles } from '../../../src/modules/societies/societies.ports';
import { readZip } from '../../../src/modules/societies/societies.zip';
import {
  onUserAnonymised,
  runBuildExport,
  runExpireExports,
  setExportBuilder,
} from '../../../src/modules/resident/resident.export.service';
import { listRoutes } from '../../../src/modules/access-control/access-control.registry';
import { app, call } from '../../helpers/auth';
import { idem } from '../../helpers/access';
import { activeGrant, enterAsSupport, platformAs } from '../../helpers/societies';
import { residentWorld, resetResident, setSocietyStatus, type World } from '../../helpers/resident';

afterAll(closeDb);
let w: World;
let events: { room: string; event: string; payload: Record<string, unknown> }[] = [];
beforeEach(async () => {
  await resetResident();
  w = await residentWorld();
  events = [];
  setRealtimeSink({ emit: e => void events.push(e), disconnectSession: () => undefined });
});

const start = (c = w.owner.c, headers = idem()) => c('post', '/me/data-export', {}, { headers });
const status = (c = w.owner.c) => c('get', '/me/data-export');
const row = () => ResidentPreference.findOne({ where: { userId: w.owner.user.id } });
const inbox = (templateKey: string) => InboxItem.findAll({ where: { userId: w.owner.user.id, templateKey } });
/** Moves the stored export times (UTC `YYYY-MM-DD HH:MM:SS`) without touching the session clock. */
async function shiftExport(o: {
  status?: string;
  requestedAt?: string;
  expiresAt?: string;
  updatedAt?: string;
}) {
  const sets = [
    o.status && 'dataExportStatus = :status',
    o.requestedAt && 'dataExportRequestedAt = :requestedAt',
    o.expiresAt && 'dataExportExpiresAt = :expiresAt',
    `updatedAt = ${o.updatedAt ? ':updatedAt' : 'updatedAt'}`,
  ].filter(Boolean);
  await sequelize.query(`UPDATE resident_preferences SET ${sets.join(', ')} WHERE userId = :u`, {
    replacements: { ...o, u: w.owner.user.id },
  });
}
async function waitInbox(templateKey: string) {
  for (let i = 0; i < 60; i++) {
    const r = await inbox(templateKey);
    if (r.length) return r;
    await new Promise(res => setTimeout(res, 50));
  }
  return inbox(templateKey);
}

describe('personal data export (8.8 – 8.10, 9.1)', () => {
  it('GET status before any request: NONE; 401 without a session', async () => {
    const r = await status();
    expect(r.body.data).toEqual({
      status: 'NONE',
      requestedAt: null,
      readyAt: null,
      expiresAt: null,
      canRequestAfter: null,
      sizeBytes: null,
      error: null,
    });
    expect((await call('get', '/me/data-export', undefined, { app: 'RESIDENT' })).status).toBe(401);
    const none = await w.owner.c('get', '/me/data-export/download-url');
    expect([none.status, none.body.code]).toEqual([404, 'EXPORT_NOT_FOUND']);
  });

  it('T25-32 request → QUEUED (202) → job → READY, notification, download URL (5 min), audit trail; zip holds the files', async () => {
    const pass = await w.owner.c(
      'post',
      '/me/visitor-passes',
      {
        passType: 'ONE_TIME',
        unitId: w.a101.id,
        visitorType: 'GUEST',
        visitorName: 'Anil Sharma',
        visitorMobile: '9812300009',
        validFrom: '2026-11-01T06:00:00.000Z',
        validUntil: '2026-11-01T10:00:00.000Z',
      },
      { headers: idem() },
    );
    expect(pass.status, JSON.stringify(pass.body)).toBe(201);
    const r = await start();
    expect(r.status).toBe(202);
    expect(r.body.data).toEqual({
      status: 'QUEUED',
      requestedAt: '2026-11-01T04:30:00.000Z',
      canRequestAfter: '2026-11-02T04:30:00.000Z',
    });
    const busy = await w.owner.c('get', '/me/data-export/download-url');
    expect([busy.status, busy.body.code]).toEqual([409, 'EXPORT_NOT_READY']);
    await drainQueues();
    const s = await status();
    expect(s.body.data).toMatchObject({
      status: 'READY',
      readyAt: '2026-11-01T04:30:00.000Z',
      expiresAt: '2026-11-08T04:30:00.000Z',
      canRequestAfter: '2026-11-02T04:30:00.000Z',
      error: null,
    });
    expect(s.body.data.sizeBytes).toBeGreaterThan(100);
    expect(events.filter(e => e.event === 'resident.export.updated').map(e => e.payload.status)).toEqual([
      'QUEUED',
      'RUNNING',
      'READY',
    ]);
    expect(await waitInbox('resident.data_export_ready')).toHaveLength(1);
    const d = await w.owner.c('get', '/me/data-export/download-url');
    expect(d.status).toBe(200);
    expect(d.headers['cache-control']).toBe('no-store');
    expect(d.body.data).toMatchObject({
      fileName: 'societyapp-my-data-2026-11-01.zip',
      expiresAt: '2026-11-01T04:35:00.000Z',
      sizeBytes: s.body.data.sizeBytes,
    });
    expect(typeof d.body.data.url).toBe('string');
    const actions = (
      await AuditLog.findAll({ where: { entityType: 'resident_preferences' }, order: [['id', 'ASC']] })
    ).map(a => [a.action, a.societyId]);
    expect(actions).toEqual([
      ['resident.data_export.requested', null],
      ['resident.data_export.completed', null],
      ['resident.data_export.downloaded', null],
    ]);
    const file = placeholderFiles.get((await row())!.dataExportFileId!)!;
    const names = [...readZip(file.content).keys()];
    for (const n of [
      'README.txt',
      'profile.json',
      'memberships.json',
      'household.json',
      'payments.json',
      'invoices.json',
      'tickets.json',
      'visitors.json',
      'bookings.json',
      'notifications.json',
      'preferences.json',
      'activity.json',
    ])
      expect(names, n).toContain(n);
    const zip = readZip(file.content);
    const visitors = JSON.parse(zip.get('visitors.json')!.toString('utf8'));
    expect(visitors[String(w.sid)].passes).toEqual([
      expect.objectContaining({
        unitLabel: 'A-101',
        visitorName: 'Anil Sharma',
        passType: 'ONE_TIME',
        status: 'ACTIVE',
        createdByMe: true,
      }),
    ]);
    expect(visitors[String(w.sid)].visits).toEqual(expect.any(Array));
    expect(zip.get('visitors.json')!.toString('utf8')).not.toContain('9812300009');
    expect(zip.get('README.txt')!.toString('utf8')).toContain('Profile, Privacy, Delete my account');
  });

  it('T25-33 a second request within 24 h: 429 with Retry-After; while QUEUED: 409 EXPORT_IN_PROGRESS', async () => {
    expect((await start()).status).toBe(202);
    const busy = await start();
    expect([busy.status, busy.body.code]).toEqual([409, 'EXPORT_IN_PROGRESS']);
    await drainQueues();
    await shiftExport({ requestedAt: '2026-11-01 03:30:00' }); // requested an hour ago
    const again = await start();
    expect([again.status, again.body.code]).toEqual([429, 'RATE_LIMITED']);
    expect(Number(again.headers['retry-after'])).toBeGreaterThan(22 * 3600);
    expect((await status()).body.data.canRequestAfter).toBe('2026-11-02T03:30:00.000Z');
  });

  it('T25-34 same Idempotency-Key twice: one export, same response; missing key: 400', async () => {
    const h = idem();
    const a = await start(w.owner.c, h);
    const b = await start(w.owner.c, h);
    expect(b.status).toBe(202);
    expect(b.body.data).toEqual(a.body.data);
    expect(await AuditLog.count({ where: { action: 'resident.data_export.requested' } })).toBe(1);
    const none = await w.owner.c('post', '/me/data-export', {});
    expect(none.status).toBe(400);
  });

  it('T25-35 without a recent sign-in: 401 REAUTH_REQUIRED; extra body field: 400', async () => {
    const extra = await w.owner.c('post', '/me/data-export', { x: 1 }, { headers: idem() });
    expect([extra.status, extra.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    advance(10 * 60_000);
    const r = await start();
    expect([r.status, r.body.code]).toEqual([401, 'REAUTH_REQUIRED']);
    expect(await row()).toBeNull();
  });

  it('T25-36 another user never sees this export (own row only)', async () => {
    await start();
    await drainQueues();
    expect((await status(w.tenant.c)).body.data.status).toBe('NONE');
    const d = await w.tenant.c('get', '/me/data-export/download-url');
    expect([d.status, d.body.code]).toEqual([404, 'EXPORT_NOT_FOUND']);
  });

  it('T25-37 after 7 days the export expires: EXPIRED, file deleted, download 404', async () => {
    await start();
    await drainQueues();
    const fileId = (await row())!.dataExportFileId!;
    expect(await runExpireExports()).toEqual({ expired: 0, stuck: 0 });
    // requested and ready 7 days and a minute ago
    await shiftExport({ requestedAt: '2026-10-25 04:29:00', expiresAt: '2026-11-01 04:29:00' });
    expect(await runExpireExports()).toEqual({ expired: 1, stuck: 0 });
    expect((await status()).body.data).toMatchObject({
      status: 'EXPIRED',
      sizeBytes: null,
      canRequestAfter: null,
    });
    await new Promise(r => setTimeout(r, 50));
    expect(placeholderFiles.get(fileId)?.status ?? 'DELETED').toBe('DELETED');
    const d = await w.owner.c('get', '/me/data-export/download-url');
    expect([d.status, d.body.code]).toEqual([404, 'EXPORT_NOT_FOUND']);
    expect((await start()).status).toBe(202);
  });

  it('T25-38 the build throws on every attempt: FAILED BUILD_FAILED after 3, failed notification; a new request is allowed', async () => {
    let calls = 0;
    setExportBuilder(() => {
      calls++;
      return Promise.reject(new Error('disk full'));
    });
    await start();
    await drainQueues();
    expect(calls).toBe(3);
    expect((await status()).body.data).toMatchObject({
      status: 'FAILED',
      error: 'BUILD_FAILED',
      canRequestAfter: null,
    });
    expect(await waitInbox('resident.data_export_failed')).toHaveLength(1);
    expect(await AuditLog.count({ where: { action: 'resident.data_export.failed' } })).toBe(1);
    setExportBuilder(null);
    expect((await start()).status).toBe(202);
    await drainQueues();
    expect((await status()).body.data.status).toBe('READY');
  });

  it('a job of a replaced request is discarded; a job stuck in QUEUED for 30 minutes is marked FAILED STUCK', async () => {
    await start();
    await drainQueues();
    await shiftExport({
      status: 'QUEUED',
      requestedAt: '2026-11-01 03:00:00',
      updatedAt: '2026-11-01 03:00:00',
    });
    await runBuildExport({ userId: w.owner.user.id, requestedAt: Date.parse('2026-11-01T02:00:00Z') });
    expect((await row())!.dataExportStatus).toBe('QUEUED');
    expect(await runExpireExports()).toEqual({ expired: 0, stuck: 1 });
    expect((await status()).body.data).toMatchObject({ status: 'FAILED', error: 'STUCK' });
    expect(await AuditLog.count({ where: { action: 'resident.data_export.failed' } })).toBe(1);
  });

  it('T25-39 a support session cannot call any export route: 403 SUPPORT_ROUTE_FORBIDDEN', async () => {
    const agent = await platformAs('platform_support');
    const s = await enterAsSupport(
      agent.cookies,
      (await activeGrant(w.sid, agent.user.id, 'READ_WRITE')).id!,
    );
    for (const [m, path] of [
      ['post', '/me/data-export'],
      ['get', '/me/data-export'],
      ['get', '/me/data-export/download-url'],
    ] as const) {
      const r = await s.c(m, path, m === 'post' ? {} : undefined, { headers: idem() });
      expect([r.status, r.body.code], path).toEqual([403, 'SUPPORT_ROUTE_FORBIDDEN']);
    }
  });

  it('T25-40 anonymisation hook: row and file removed, purged audit; a second call is a no-op', async () => {
    await start();
    await drainQueues();
    const fileId = (await row())!.dataExportFileId!;
    await sequelize.transaction(t => onUserAnonymised(w.owner.user.id, t));
    expect(await row()).toBeNull();
    await new Promise(r => setTimeout(r, 50));
    expect(placeholderFiles.get(fileId)?.status ?? 'DELETED').toBe('DELETED');
    expect(await AuditLog.count({ where: { action: 'resident.data_export.purged' } })).toBe(1);
    await sequelize.transaction(t => onUserAnonymised(w.owner.user.id, t));
    expect(await AuditLog.count({ where: { action: 'resident.data_export.purged' } })).toBe(1);
  });

  it('T25-56 the export works while the society is SUSPENDED and CLOSED (user-level)', async () => {
    await setSocietyStatus(w.sid, 'CLOSED');
    expect((await start()).status).toBe(202);
    await drainQueues();
    expect((await status()).body.data.status).toBe('READY');
  });
});

describe('route wiring (8.0)', () => {
  it('allow-list, step-up, idempotency and support flags match the contract', () => {
    const routes = listRoutes(app);
    const r = (method: string, path: string) => routes.find(x => x.method === method && x.path === path)!;
    for (const [m, p] of [
      ['PATCH', '/me/preferences'],
      ['POST', '/me/data-export'],
      ['PUT', '/me/active-unit'],
    ])
      expect(r(m, p).allowWhenSuspended, p).toBe(true);
    expect(r('POST', '/me/data-export')).toMatchObject({
      stepUp: true,
      idempotent: true,
      noSupportAccess: true,
    });
    expect(r('GET', '/me/data-export').noSupportAccess).toBe(true);
    expect(r('GET', '/me/data-export/download-url').noSupportAccess).toBe(true);
    expect(r('GET', '/me/home')).toMatchObject({
      kind: 'society',
      permissions: ['resident.home.view'],
      features: ['reports.resident_dashboard_card'],
    });
    for (const p of ['/me/units', '/me/search'])
      expect(r('GET', p).permissions, p).toEqual(['resident.home.view']);
    for (const p of ['/me/app-config', '/me/preferences', '/me/data-export'])
      expect(r('GET', p).kind, p).not.toBe('society');
  });
});
