import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, SavedReport, Society, closeDb } from '../../../src/models';
import { resetRateLimits } from '../../../src/middlewares/rateLimit.middleware';
import { LIMITS } from '../../../src/modules/reports/reports.constants';
import { setReportsSeams, type ValidatedParams } from '../../../src/modules/reports/reports.ports';
import { registerReport, unregisterReport } from '../../../src/modules/reports/reports.registry';
import {
  makeSavedReport,
  reportsWorld,
  resetReports,
  type Member,
  type ReportsWorld,
} from '../../helpers/reports';

import { ValidationError } from '../../../src/utils/errors';
import { invalidateSociety } from '../../../src/modules/access-control/access-control.public';

afterAll(closeDb);

const defaulters = (version = 1, filters = ['minDaysOverdue', 'minAmountPaise']) =>
  registerReport({
    key: 'finance.defaulters',
    version,
    columns: [
      { key: 'unitId', label: 'Unit', type: 'INT' },
      { key: 'unitLabel', label: 'Flat', type: 'TEXT' },
      { key: 'overduePaise', label: 'Overdue', type: 'MONEY' },
    ],
    filters: filters.map(name => ({ name, type: 'INT' as const })),
    sortWhitelist: ['overduePaise'],
    defaultSort: null,
    rowKey: 'unitId',
    drill: [],
    read: async () => ({ rows: [], total: 0 }),
  });
const modes: string[] = [];
function fakeSeams() {
  defaulters();
  setReportsSeams({
    validateParams: async (_ctx, _key, input, mode): Promise<ValidatedParams> => {
      modes.push(mode);
      if (input.params && 'bogus' in input.params) {
        throw new ValidationError([{ field: 'params.bogus', message: 'Unknown filter' }]);
      }
      return {
        params: input.params ?? {},
        dates: { from: null, to: null, asOf: null },
        columns: input.columns ?? null,
        sortBy: input.sortBy ?? null,
        sortDir: input.sortDir ?? 'DESC',
        warnings: [],
      };
    },
  });
}

const idem = () => ({ headers: { 'Idempotency-Key': randomUUID() } });
const create = (m: Member, body: Record<string, unknown>) => m.c('post', '/reports/saved', body, idem());
const base = (name: string, o: Record<string, unknown> = {}) => ({
  name,
  reportKey: 'finance.defaulters',
  params: { minDaysOverdue: 90, minAmountPaise: 500000 },
  ...o,
});

describe('module 24 part 24.4: saved reports (5.6, 8.7)', () => {
  let w: ReportsWorld;
  beforeAll(async () => {
    await resetReports();
    w = await reportsWorld('PREMIUM');
  }, 180_000);
  beforeEach(async () => {
    fakeSeams();
    await resetRateLimits();
  });

  it('create PRIVATE → 201 with the contract shape and an audit row; params validated in saved mode (BR-24-21)', async () => {
    const r = await create(w.m.chairman, base('Wing overdue'));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({
      name: 'Wing overdue',
      reportKey: 'finance.defaulters',
      reportName: 'Defaulters',
      reportVersion: 1,
      params: { minDaysOverdue: 90, minAmountPaise: 500000 },
      columns: null,
      visibility: 'PRIVATE',
      sharedRoleKeys: null,
      ownerUserId: w.m.chairman.userId,
      isMine: true,
      version: 1,
      warnings: [],
      unavailable: false,
    });
    expect(typeof r.body.data.ownerName).toBe('string');
    expect(modes).toContain('saved');
    expect(
      await AuditLog.count({ where: { action: 'reports.saved.created', entityId: String(r.body.data.id) } }),
    ).toBe(1);
    expect((await create(w.m.chairman, base('Bad', { params: { bogus: 1 } }))).status).toBe(400);
    expect((await create(w.m.chairman, base('Bad', { reportKey: 'finance.nope' }))).body.code).toBe(
      'REPORT_NOT_FOUND',
    );
    expect(
      (await create(w.m.chairman, base('Pack', { reportKey: 'advanced.committee_pack' }))).body.code,
    ).toBe('REPORT_NOT_RUNNABLE');
  });

  it('T24-39 SHARED with treasurer: Treasurer sees it, Committee member does not (list and 404 on GET)', async () => {
    const r = await create(
      w.m.chairman,
      base('Shared overdue', { visibility: 'SHARED', sharedRoleKeys: ['treasurer'] }),
    );
    expect(r.status).toBe(201);
    expect(
      await AuditLog.count({ where: { action: 'reports.saved.shared', entityId: String(r.body.data.id) } }),
    ).toBe(1);
    const id = r.body.data.id;
    const tl = await w.m.treasurer.c('get', '/reports/saved?scope=shared');
    expect(tl.body.data.map((x: { id: number }) => x.id)).toContain(id);
    expect(tl.body.data.find((x: { id: number }) => x.id === id).isMine).toBe(false);
    expect((await w.m.treasurer.c('get', `/reports/saved/${id}`)).status).toBe(200);
    const cl = await w.m.committee_member.c('get', '/reports/saved');
    expect(cl.body.data.map((x: { id: number }) => x.id)).not.toContain(id);
    expect((await w.m.committee_member.c('get', `/reports/saved/${id}`)).status).toBe(404);
    // the Treasurer cannot edit it (403); not shared → 404
    expect(
      (await w.m.treasurer.c('patch', `/reports/saved/${id}`, { name: 'Mine now', version: 1 })).status,
    ).toBe(403);
  });

  it('sharing rules: export permission (403), roles required (400), unknown role (422 SHARE_ROLE_INVALID)', async () => {
    const cm = await create(
      w.m.committee_member,
      base('CM share', { visibility: 'SHARED', sharedRoleKeys: ['treasurer'] }),
    );
    expect([cm.status, cm.body.code]).toEqual([403, 'PERMISSION_DENIED']);
    expect((await create(w.m.chairman, base('No roles', { visibility: 'SHARED' }))).status).toBe(400);
    const bad = await create(
      w.m.chairman,
      base('Bad role', { visibility: 'SHARED', sharedRoleKeys: ['astronaut'] }),
    );
    expect([bad.status, bad.body.code]).toEqual([422, 'SHARE_ROLE_INVALID']);
    expect(
      (await create(w.m.chairman, base('Private roles', { sharedRoleKeys: ['treasurer'] }))).status,
    ).toBe(400);
  });

  it('report rights: the Facility Manager cannot save a finance report (403)', async () => {
    const r = await create(w.m.facility_manager, base('FM'));
    expect([r.status, r.body.code]).toEqual([403, 'PERMISSION_DENIED']);
  });

  it('T24-40 name taken 409; 26th private for a user and 101st in a society → 422 SAVED_REPORT_LIMIT_REACHED', async () => {
    await create(w.m.secretary, base('Dup'));
    const dup = await create(w.m.secretary, base('Dup'));
    expect([dup.status, dup.body.code]).toEqual([409, 'SAVED_REPORT_NAME_TAKEN']);
    const mine = await SavedReport.count({
      where: { ownerUserId: w.m.secretary.userId, visibility: 'PRIVATE' },
    });
    for (let i = mine; i < LIMITS.privateSavedPerUser; i++)
      await makeSavedReport(w.sid, w.m.secretary.userId, { name: `P${i}` });
    const over = await create(w.m.secretary, base('One too many'));
    expect([over.status, over.body.code]).toEqual([422, 'SAVED_REPORT_LIMIT_REACHED']);
    // the society cap counts every row
    const all = await SavedReport.count({ where: { societyId: w.sid } });
    for (let i = all; i < LIMITS.savedPerSociety; i++)
      await makeSavedReport(w.sid, w.m.auditor.userId, {
        name: `S${i}`,
        visibility: 'SHARED',
        sharedRoleKeys: ['auditor'],
      });
    const cap = await create(w.m.treasurer, base('Society cap'));
    expect([cap.status, cap.body.code]).toEqual([422, 'SAVED_REPORT_LIMIT_REACHED']);
    await SavedReport.destroy({
      where: { societyId: w.sid, ownerUserId: [w.m.secretary.userId, w.m.auditor.userId] },
    });
  });

  it('T24-41 PATCH with an old version → 409 STALE_VERSION; a good PATCH shares and bumps the version', async () => {
    const r = await create(w.m.chairman, base('Patch me'));
    const id = r.body.data.id;
    const ok = await w.m.chairman.c('patch', `/reports/saved/${id}`, {
      name: 'Patched',
      visibility: 'SHARED',
      sharedRoleKeys: ['secretary'],
      version: 1,
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data).toMatchObject({
      name: 'Patched',
      visibility: 'SHARED',
      sharedRoleKeys: ['secretary'],
      version: 2,
    });
    const stale = await w.m.chairman.c('patch', `/reports/saved/${id}`, { name: 'Again', version: 1 });
    expect([stale.status, stale.body.code]).toEqual([409, 'STALE_VERSION']);
    const back = await w.m.chairman.c('patch', `/reports/saved/${id}`, {
      visibility: 'PRIVATE',
      sharedRoleKeys: null,
      version: 2,
    });
    expect(back.body.data).toMatchObject({ visibility: 'PRIVATE', sharedRoleKeys: null, version: 3 });
    expect(await AuditLog.count({ where: { action: 'reports.saved.shared', entityId: String(id) } })).toBe(2);
    expect(
      (
        await w.m.chairman.c('patch', `/reports/saved/${id}`, {
          reportKey: 'finance.payments_register',
          version: 3,
        })
      ).status,
    ).toBe(400);
  });

  it('list filters: scope, reportKey, q, sort by name', async () => {
    await create(w.m.auditor, base('Zeta'));
    await create(w.m.auditor, base('alpha'));
    const r = await w.m.auditor.c('get', '/reports/saved?scope=mine&sortBy=name&sortDir=ASC&q=a');
    expect(r.body.data.map((x: { name: string }) => x.name)).toEqual(['alpha', 'Zeta']);
    const p = await w.m.auditor.c('get', '/reports/saved?scope=mine&limit=1&page=2&sortBy=name&sortDir=ASC');
    expect([p.body.data[0].name, p.body.pagination.total]).toEqual(['Zeta', 2]);
    expect(
      (await w.m.auditor.c('get', '/reports/saved?reportKey=finance.payments_register&scope=mine')).body.data,
    ).toEqual([]);
    expect((await w.m.auditor.c('get', '/reports/saved?scope=bogus')).status).toBe(400);
  });

  it('columns need reports.custom_report_builder (Premium) and are kept in order', async () => {
    const r = await create(w.m.chairman, base('Cols', { columns: ['overduePaise', 'unitLabel'] }));
    expect(r.body.data.columns).toEqual(['overduePaise', 'unitLabel']);
  });

  it('BR-24-26 a newer definition drops removed filters and columns with warnings; a removed key is unavailable', async () => {
    const row = await makeSavedReport(w.sid, w.m.chairman.userId, {
      name: 'Old def',
      params: { minDaysOverdue: 90, wing: 'B', preset: 'TODAY' },
      columns: ['unitLabel', 'ownerMobile'],
    });
    defaulters(2, ['minDaysOverdue']);
    const r = await w.m.chairman.c('get', `/reports/saved/${row.id}`);
    expect(r.body.data.params).toEqual({ minDaysOverdue: 90, preset: 'TODAY' });
    expect(r.body.data.columns).toEqual(['unitLabel']);
    expect(r.body.data.warnings).toEqual([
      "Filter 'wing' is no longer available",
      "Column 'ownerMobile' is no longer available",
    ]);
    const gone = await makeSavedReport(w.sid, w.m.chairman.userId, {
      name: 'Gone',
      reportKey: 'finance.defaulters',
    });
    await SavedReport.update({ reportKey: 'finance.removed_report' }, { where: { id: gone.id } });
    const g = await w.m.chairman.c('get', `/reports/saved/${gone.id}`);
    expect([g.status, g.body.data.unavailable]).toEqual([200, true]);
    unregisterReport('finance.defaulters');
  });

  it('delete: owner 204 + audit; non-owner 403; SHARED deletable with settings.members.edit', async () => {
    const own = (await create(w.m.chairman, base('Del'))).body.data.id;
    expect((await w.m.chairman.c('delete', `/reports/saved/${own}`)).status).toBe(204);
    expect(await AuditLog.count({ where: { action: 'reports.saved.deleted', entityId: String(own) } })).toBe(
      1,
    );
    const shared = await makeSavedReport(w.sid, w.m.secretary.userId, {
      name: 'Shared del',
      visibility: 'SHARED',
      sharedRoleKeys: ['treasurer'],
    });
    expect((await w.m.treasurer.c('delete', `/reports/saved/${shared.id}`)).status).toBe(403);
    // the chairman holds settings.members.edit (module 03 matrix)
    expect((await w.m.chairman.c('delete', `/reports/saved/${shared.id}`)).status).toBe(204);
  });

  it('T24-06 another society’s saved report is 404 for GET, PATCH and DELETE', async () => {
    const other = await reportsWorld('PREMIUM', 'Other saved CHS', ['chairman']);
    const theirs = await makeSavedReport(other.sid, other.m.chairman.userId, { name: 'Theirs' });
    expect((await w.m.chairman.c('get', `/reports/saved/${theirs.id}`)).status).toBe(404);
    expect(
      (await w.m.chairman.c('patch', `/reports/saved/${theirs.id}`, { name: 'x y', version: 1 })).status,
    ).toBe(404);
    expect((await w.m.chairman.c('delete', `/reports/saved/${theirs.id}`)).status).toBe(404);
    expect((await SavedReport.findByPk(theirs.id))!.name).toBe('Theirs');
  });

  it('T24-27 / T24-48: Starter → 402; SUSPENDED → 423 on save, reads still work', async () => {
    const starter = await reportsWorld('STARTER', 'Starter saved CHS', ['chairman']);
    const s = await create(starter.m.chairman, base('Starter'));
    expect([s.status, s.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
    // a saved-report link on Starter names the missing feature and its plans (FE plan-lock page)
    const run = await starter.m.chairman.c('get', '/reports/finance.defaulters/run?savedReportId=1');
    expect([run.status, run.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
    expect(run.body.errors[0]).toMatchObject({ field: 'entitlementKey', currentPlan: 'STARTER' });
    expect(run.body.errors[0].availableIn.length).toBeGreaterThan(0);
    await Society.update(
      { status: 'SUSPENDED', suspendedAt: new Date(), suspensionCause: 'MANUAL' } as never,
      { where: { id: w.sid } },
    );
    try {
      await invalidateSociety(w.sid);
      const r = await create(w.m.chairman, base('While suspended'));
      expect([r.status, r.body.code]).toEqual([423, 'SOCIETY_SUSPENDED']);
      expect((await w.m.chairman.c('get', '/reports/saved')).status).toBe(200);
    } finally {
      await Society.update({ status: 'ACTIVE', suspendedAt: null, suspensionCause: null } as never, {
        where: { id: w.sid },
      });
      await invalidateSociety(w.sid);
    }
  });
});
