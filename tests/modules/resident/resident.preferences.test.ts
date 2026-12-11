import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, ResidentPreference, Society, User, closeDb } from '../../../src/models';
import { setNow } from '../../../src/lib/clock';
import { capDefaults } from '../../../src/modules/resident/resident.preferences.service';
import { call } from '../../helpers/auth';
import { residentSociety } from '../../helpers/residents';
import { residentWorld, resetResident, setSocietyStatus, type World } from '../../helpers/resident';

afterAll(closeDb);
let w: World;
beforeEach(async () => {
  await resetResident();
  w = await residentWorld();
});

const prefsAudits = () => AuditLog.count({ where: { action: 'resident.preferences.updated' } });

describe('GET /me/preferences (8.3)', () => {
  it('401 without a session; lazy creates the row with defaults', async () => {
    const anon = await call('get', '/me/preferences', undefined, { app: 'RESIDENT' });
    expect([anon.status, anon.body.code]).toEqual([401, 'UNAUTHENTICATED']);
    expect(await ResidentPreference.count()).toBe(0);
    const r = await w.owner.c('get', '/me/preferences');
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual({
      language: null,
      effectiveLanguage: 'en-IN',
      themeMode: 'SYSTEM',
      textSize: 'NORMAL',
      highContrast: false,
      simpleMode: false,
      defaultUnitBySociety: {},
      homeLayout: { cardOrder: null, hiddenCards: [], quickActions: null },
      dismissedTips: [],
      lastSeenVersions: {},
      lastHomeSeenAt: null,
      onboardingCompletedAt: null,
      pushPromptSnoozedUntil: null,
      version: 1,
    });
    // a second read does not create another row
    await w.owner.c('get', '/me/preferences');
    expect(await ResidentPreference.count({ where: { userId: w.owner.user.id } })).toBe(1);
  });
});

describe('PATCH /me/preferences (8.4)', () => {
  it('T25-17 language and text size: 200, version +1, audit resident.preferences.updated (societyId NULL)', async () => {
    const r = await w.owner.c('patch', '/me/preferences', {
      version: 1,
      language: 'hi-IN',
      textSize: 'LARGE',
    });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({
      language: 'hi-IN',
      effectiveLanguage: 'hi-IN',
      textSize: 'LARGE',
      version: 2,
    });
    const a = await AuditLog.findOne({ where: { action: 'resident.preferences.updated' } });
    expect(a).toMatchObject({
      societyId: null,
      entityType: 'resident_preferences',
      actorUserId: w.owner.user.id,
    });
    expect(a!.after).toEqual({ language: 'hi-IN', textSize: 'LARGE' });
  });

  it('T25-18 a platform locale the app is not translated in: 422 LOCALE_NOT_AVAILABLE; unknown locale 400', async () => {
    const r = await w.owner.c('patch', '/me/preferences', { version: 1, language: 'ta-IN' });
    expect([r.status, r.body.code]).toEqual([422, 'LOCALE_NOT_AVAILABLE']);
    const bad = await w.owner.c('patch', '/me/preferences', { version: 1, language: 'fr-FR' });
    expect([bad.status, bad.body.code]).toEqual([400, 'VALIDATION_FAILED']);
  });

  it('T25-19 home layout rules: 3, 9, duplicate quick actions and a hidden header are 422; 4 and 8 succeed', async () => {
    const qa = [
      'PAY',
      'INVITE_GUEST',
      'RAISE_COMPLAINT',
      'REPORT_BUILDING_ISSUE',
      'BOOK_AMENITY',
      'NOTICES',
      'DAILY_HELP',
      'GATE_PASS',
      'RECEIPTS',
    ];
    for (const homeLayout of [
      { quickActions: qa.slice(0, 3) },
      { quickActions: qa },
      { quickActions: ['PAY', 'PAY', 'NOTICES', 'POLLS'] },
      { hiddenCards: ['header'] },
      { cardOrder: ['dues', 'bogus'] },
      { quickActions: ['PAY', 'NOTICES', 'POLLS', 'FLY'] },
    ]) {
      const r = await w.owner.c('patch', '/me/preferences', { version: 1, homeLayout });
      expect([r.status, r.body.code], JSON.stringify(homeLayout)).toEqual([422, 'HOME_LAYOUT_INVALID']);
    }
    const four = await w.owner.c('patch', '/me/preferences', {
      version: 1,
      homeLayout: { quickActions: qa.slice(0, 4) },
    });
    expect(four.status).toBe(200);
    const eight = await w.owner.c('patch', '/me/preferences', {
      version: 2,
      homeLayout: { quickActions: qa.slice(0, 8), hiddenCards: ['tips'] },
    });
    expect(eight.body.data.homeLayout).toEqual({
      cardOrder: null,
      hiddenCards: ['tips'],
      quickActions: qa.slice(0, 8),
    });
    // null resets one key only
    const reset = await w.owner.c('patch', '/me/preferences', {
      version: 3,
      homeLayout: { quickActions: null },
    });
    expect(reset.body.data.homeLayout).toEqual({
      cardOrder: null,
      hiddenCards: ['tips'],
      quickActions: null,
    });
  });

  it('T25-20 400 VALIDATION_FAILED: unknown tip, unknown lastSeen key, only version, unknown field, bad dates', async () => {
    for (const body of [
      { version: 1, dismissedTips: ['flyKite'] },
      { version: 1, lastSeenVersions: { x: 'v1' } },
      { version: 1, lastSeenVersions: { terms: 'v 1' } },
      { version: 1 },
      { version: 1, colour: 'red' },
      { version: 1, lastHomeSeenAt: '2026-11-01T05:00:00Z' }, // 30 minutes in the future
      { version: 1, pushPromptSnoozedUntil: '2027-03-01T00:00:00Z' }, // > 90 days
      { version: 1, pushPromptSnoozedUntil: '2026-10-01T00:00:00Z' }, // past
      { version: 0, themeMode: 'DARK' },
    ]) {
      const r = await w.owner.c('patch', '/me/preferences', body);
      expect([r.status, r.body.code], JSON.stringify(body)).toEqual([400, 'VALIDATION_FAILED']);
    }
  });

  it('tips add (union) and remove; lastSeenVersions merge by key; snooze within 90 days', async () => {
    let r = await w.owner.c('patch', '/me/preferences', {
      version: 1,
      dismissedTips: ['addVehicle', 'installApp'],
      lastSeenVersions: { whatsNew: '2026.10' },
      pushPromptSnoozedUntil: '2026-12-01T04:30:00.000Z',
    });
    expect(r.body.data).toMatchObject({
      dismissedTips: ['addVehicle', 'installApp'],
      pushPromptSnoozedUntil: '2026-12-01T04:30:00.000Z',
    });
    r = await w.owner.c('patch', '/me/preferences', {
      version: 2,
      dismissedTips: ['addVehicle', 'addPet'],
      removeTips: ['installApp'],
      lastSeenVersions: { terms: 'v3' },
    });
    expect(r.body.data.dismissedTips).toEqual(['addVehicle', 'addPet']);
    expect(r.body.data.lastSeenVersions).toEqual({ whatsNew: '2026.10', terms: 'v3' });
  });

  it('T25-21 two PATCH calls with the same version: one 200, one 409 STALE_VERSION', async () => {
    const [a, b] = await Promise.all([
      w.owner.c('patch', '/me/preferences', { version: 1, themeMode: 'DARK' }),
      w.owner.c('patch', '/me/preferences', { version: 1, themeMode: 'LIGHT' }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect([a, b].find(x => x.status === 409)!.body.code).toBe('STALE_VERSION');
  });

  it('T25-22 defaultUnitBySociety with a unit the caller does not hold, or a society they are not in: 404 UNIT_NOT_FOUND', async () => {
    const notMine = await w.owner.c('patch', '/me/preferences', {
      version: 1,
      defaultUnitBySociety: { [String(w.sid)]: w.a103.id },
    });
    expect([notMine.status, notMine.body.code]).toEqual([404, 'UNIT_NOT_FOUND']);
    const other = await residentSociety({ flats: 1, name: 'Green Park CHS' });
    const foreign = await w.owner.c('patch', '/me/preferences', {
      version: 1,
      defaultUnitBySociety: { [String(other.society.id)]: other.unit(1).id },
    });
    expect([foreign.status, foreign.body.code]).toEqual([404, 'UNIT_NOT_FOUND']);
    const ok = await w.owner.c('patch', '/me/preferences', {
      version: 1,
      defaultUnitBySociety: { [String(w.sid)]: w.a102.id },
    });
    expect(ok.body.data.defaultUnitBySociety).toEqual({ [String(w.sid)]: w.a102.id });
    const removed = await w.owner.c('patch', '/me/preferences', {
      version: 2,
      defaultUnitBySociety: { [String(w.sid)]: null },
    });
    expect(removed.body.data.defaultUnitBySociety).toEqual({});
  });

  it('T25-23 UI-state fields only: 200 and no audit row (BR-25-33)', async () => {
    const r = await w.owner.c('patch', '/me/preferences', {
      version: 1,
      defaultUnitBySociety: { [String(w.sid)]: w.a101.id },
      lastSeenVersions: { tour: 'v1' },
      lastHomeSeenAt: '2026-11-01T04:00:00Z',
      pushPromptSnoozedUntil: null,
    });
    expect(r.status).toBe(200);
    expect(await prefsAudits()).toBe(0);
    // a write of the same value of an audited field is no change either
    await w.owner.c('patch', '/me/preferences', { version: 2, themeMode: 'SYSTEM' });
    expect(await prefsAudits()).toBe(0);
  });

  it('T25-24 21 societies in defaultUnitBySociety: 20 kept, the oldest dropped (BR-25-32)', () => {
    const map: Record<string, number> = {};
    for (let i = 1; i <= 21; i++) map[String(i)] = 100 + i;
    const active = new Set(Array.from({ length: 21 }, (_, i) => i + 1));
    const out = capDefaults(map, ['21'], active);
    expect(Object.keys(out)).toHaveLength(20);
    expect(out['1']).toBeUndefined();
    expect(out['21']).toBe(121);
    // a society the user left goes first
    active.delete(10);
    const out2 = capDefaults(map, ['21'], active);
    expect(out2['10']).toBeUndefined();
    expect(out2['1']).toBe(101);
  });

  it('simple mode forces at least LARGE text (BR-25-23); effective language follows users.locale (BR-25-24)', async () => {
    const r = await w.owner.c('patch', '/me/preferences', { version: 1, simpleMode: true });
    expect(r.body.data).toMatchObject({ simpleMode: true, textSize: 'LARGE' });
    // BR-25-24: users.locale (ta-IN is not a UI locale) is skipped, the society locale applies
    await User.update({ locale: 'ta-IN' } as never, { where: { id: w.tenant.user.id } });
    await Society.update({ locale: 'mr-IN' } as never, { where: { id: w.sid } });
    const g = await w.tenant.c('get', '/me/preferences');
    expect(g.body.data.effectiveLanguage).toBe('mr-IN');
  });

  it('T25-26 / T25-56 PATCH works while the society is SUSPENDED and CLOSED (user-level)', async () => {
    for (const status of ['SUSPENDED', 'CLOSED'] as const) {
      await setSocietyStatus(w.sid, status);
      const cur = await w.owner.c('get', '/me/preferences');
      const r = await w.owner.c('patch', '/me/preferences', {
        version: cur.body.data.version,
        themeMode: 'DARK',
      });
      expect(r.status, status).toBe(200);
    }
    setNow('2026-11-01T04:30:00Z');
  });
});
