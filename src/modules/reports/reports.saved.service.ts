import { UniqueConstraintError, type Transaction } from 'sequelize';
import { SavedReport, sequelize } from '../../models';
import { audit } from '../../utils/audit';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnprocessableError,
  ValidationError,
} from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { AUDIT, ENT, ENTITY, ERR, LIMITS, PERM, type SortDir, type Visibility } from './reports.constants';
import { reportsSeams } from './reports.ports';
import { reportDefinition, reportMeta } from './reports.registry';
import { pagination } from './reports.paging';
import type { ListResult, SavedReportDto } from './reports.types';
import {
  assertPlan,
  assertReportRights,
  holdsAll,
  metaOrThrow,
  namesOf,
  reportPlanKeys,
  roleExists,
  societyIdOf,
  userIdOf,
} from './reports.exports.access';

/**
 * Part 24.4 (README section 7): saved reports (5.6, 8.7, BR-24-21…27). At most 100 rows per society, so lists filter, sort and page in
 * memory (the SHARED rule needs the caller's role and the report's rights, which SQL cannot see).
 */
type Body = Record<string, unknown>;
/** Date keys every report understands (kept when a definition changes, BR-24-26). */
const COMMON_PARAMS = new Set(['preset', 'from', 'to', 'asOf', 'financialYear', 'month']);

const notFound = () => new NotFoundError(ERR.notFound, 'Saved report not found');

/** BR-24-23: the owner, or a SHARED report whose roles include the caller's role and whose report the caller may run. */
export function canSee(ctx: Ctx, row: SavedReport): boolean {
  if (row.societyId !== societyIdOf(ctx)) return false;
  if (row.ownerUserId === userIdOf(ctx)) return true;
  if (row.visibility !== 'SHARED') return false;
  const role = ctx.membership?.roleKey;
  if (!role || !(row.sharedRoleKeysJson ?? []).includes(role)) return false;
  const meta = reportMeta(row.reportKey);
  return Boolean(meta) && holdsAll(ctx.permissions, meta!.requires);
}
/** A saved report the caller may use (exports and schedules take `savedReportId`); else `404 NOT_FOUND`. */
export async function visibleSaved(ctx: Ctx, id: number, t?: Transaction): Promise<SavedReport> {
  const row = await SavedReport.findOne({ where: { id, societyId: societyIdOf(ctx) }, transaction: t });
  if (!row || !canSee(ctx, row)) throw notFound();
  return row;
}

/** BR-24-26: params and columns the current definition no longer has are dropped with a warning; a removed key is `unavailable`. */
export function upgrade(row: SavedReport): {
  params: Record<string, unknown>;
  columns: string[] | null;
  sortBy: string | null;
  warnings: string[];
  unavailable: boolean;
} {
  const meta = reportMeta(row.reportKey);
  const params = { ...(row.paramsJson ?? {}) };
  let columns = row.columnsJson ?? null;
  let sortBy = row.sortBy ?? null;
  if (!meta)
    return { params, columns, sortBy, warnings: ['This report is no longer available'], unavailable: true };
  const def = reportDefinition(row.reportKey);
  const warnings: string[] = [];
  if (def && def.version !== row.reportVersion) {
    const filters = new Set(def.filters.map(f => f.name));
    for (const k of Object.keys(params))
      if (!COMMON_PARAMS.has(k) && !filters.has(k)) {
        delete params[k];
        warnings.push(`Filter '${k}' is no longer available`);
      }
    if (columns) {
      const keys = new Set(def.columns.map(c => c.key));
      const kept = columns.filter(c => keys.has(c));
      for (const c of columns) if (!keys.has(c)) warnings.push(`Column '${c}' is no longer available`);
      columns = kept.length ? kept : null;
    }
    if (sortBy && !def.sortWhitelist.includes(sortBy)) {
      warnings.push(`Sorting by '${sortBy}' is no longer available`);
      sortBy = null;
    }
  }
  return { params, columns, sortBy, warnings, unavailable: false };
}

const iso = (d: Date | null | undefined): string | null => (d ? new Date(d).toISOString() : null);
async function toDtos(ctx: Ctx, rows: SavedReport[]): Promise<SavedReportDto[]> {
  const names = await namesOf(rows.map(r => r.ownerUserId));
  return rows.map(r => {
    const u = upgrade(r);
    return {
      id: r.id!,
      name: r.name,
      reportKey: r.reportKey,
      reportName: reportMeta(r.reportKey)?.name ?? r.reportKey,
      reportVersion: r.reportVersion,
      params: u.params,
      columns: u.columns,
      sortBy: u.sortBy,
      sortDir: r.sortDir,
      visibility: r.visibility,
      sharedRoleKeys: r.sharedRoleKeysJson ?? null,
      ownerUserId: r.ownerUserId,
      ownerName: names.get(r.ownerUserId) ?? null,
      isMine: r.ownerUserId === userIdOf(ctx),
      lastRunAt: iso(r.lastRunAt),
      version: r.version,
      warnings: u.warnings,
      unavailable: u.unavailable,
      createdAt: iso(r.createdAt)!,
      updatedAt: iso(r.updatedAt)!,
    };
  });
}
const toDto = async (ctx: Ctx, r: SavedReport) => (await toDtos(ctx, [r]))[0]!;

/** BR-24-23: `SHARED` needs `reports.reports.export` and 1–10 role keys of the society; `PRIVATE` carries none. */
async function sharing(
  ctx: Ctx,
  visibility: Visibility,
  roleKeys: string[] | null | undefined,
): Promise<string[] | null> {
  if (visibility === 'PRIVATE') {
    if (roleKeys?.length)
      throw new ValidationError([{ field: 'sharedRoleKeys', message: 'Only a SHARED report has role keys' }]);
    return null;
  }
  if (!ctx.permissions?.has(PERM.reportsExport))
    throw new ForbiddenError(ERR.permissionDenied, 'You cannot share saved reports');
  if (!roleKeys?.length)
    throw new ValidationError([{ field: 'sharedRoleKeys', message: 'Choose 1 to 10 roles to share with' }]);
  for (const k of roleKeys)
    if (!(await roleExists(societyIdOf(ctx), k)))
      throw new UnprocessableError(ERR.shareRoleInvalid, `Role ${k} does not exist in this society`, [
        { field: 'sharedRoleKeys', message: k },
      ]);
  return roleKeys;
}

/** BR-24-22 caps. */
async function assertCaps(ctx: Ctx, privateAdded: boolean, newRow: boolean, t: Transaction): Promise<void> {
  const societyId = societyIdOf(ctx);
  if (newRow && (await SavedReport.count({ where: { societyId }, transaction: t })) >= LIMITS.savedPerSociety)
    throw new UnprocessableError(
      ERR.savedLimit,
      `A society can keep at most ${LIMITS.savedPerSociety} saved reports`,
    );
  if (
    privateAdded &&
    (await SavedReport.count({
      where: { societyId, ownerUserId: userIdOf(ctx), visibility: 'PRIVATE' },
      transaction: t,
    })) >= LIMITS.privateSavedPerUser
  )
    throw new UnprocessableError(
      ERR.savedLimit,
      `You can keep at most ${LIMITS.privateSavedPerUser} private saved reports`,
    );
}
async function assertNameFree(
  ctx: Ctx,
  name: string,
  exceptId: number | null,
  t: Transaction,
): Promise<void> {
  const hit = await SavedReport.findOne({
    where: { societyId: societyIdOf(ctx), ownerUserId: userIdOf(ctx), name },
    attributes: ['id'],
    transaction: t,
  });
  if (hit && hit.id !== exceptId) throw nameTaken();
}
const nameTaken = () =>
  new ConflictError(ERR.savedNameTaken, 'You already have a saved report with this name');
const record = (r: SavedReport) => ({
  name: r.name,
  reportKey: r.reportKey,
  reportVersion: r.reportVersion,
  params: r.paramsJson,
  columns: r.columnsJson,
  sortBy: r.sortBy,
  sortDir: r.sortDir,
  visibility: r.visibility,
  sharedRoleKeys: r.sharedRoleKeysJson,
  ownerUserId: r.ownerUserId,
  version: r.version,
});

// ------------------------------------------------------------------ 8.7 routes
export async function listSaved(ctx: Ctx, q: Body): Promise<ListResult<SavedReportDto>> {
  const scope = (q.scope as 'mine' | 'shared' | 'all') ?? 'all';
  const page = Number(q.page ?? 1);
  const limit = Number(q.limit ?? LIMITS.pageDefault);
  const me = userIdOf(ctx);
  const rows = (await SavedReport.findAll({ where: { societyId: societyIdOf(ctx) } })).filter(r => {
    if (!canSee(ctx, r)) return false;
    if (scope === 'mine' && r.ownerUserId !== me) return false;
    if (scope === 'shared' && r.ownerUserId === me) return false;
    if (q.reportKey && r.reportKey !== q.reportKey) return false;
    if (q.q && !r.name.toLowerCase().includes(String(q.q).toLowerCase())) return false;
    return true;
  });
  const sortBy = (q.sortBy as string) ?? 'updatedAt';
  const dir = (q.sortDir as SortDir) === 'ASC' ? 1 : -1;
  const keyOf = (r: SavedReport): string | number =>
    sortBy === 'name'
      ? r.name.toLowerCase()
      : sortBy === 'lastRunAt'
        ? r.lastRunAt
          ? new Date(r.lastRunAt).getTime()
          : -1
        : new Date(r.updatedAt).getTime();
  rows.sort((a, b) => {
    const x = keyOf(a);
    const y = keyOf(b);
    if (x !== y) return (x < y ? -1 : 1) * dir;
    return a.id! - b.id!;
  });
  return {
    data: await toDtos(ctx, rows.slice((page - 1) * limit, page * limit)),
    pagination: pagination(page, limit, rows.length),
  };
}

export async function createSaved(ctx: Ctx, body: Body): Promise<SavedReportDto> {
  const societyId = societyIdOf(ctx);
  const meta = metaOrThrow(String(body.reportKey));
  if (!meta.runnable)
    throw new UnprocessableError(ERR.reportNotRunnable, 'This report cannot be saved as a table');
  assertReportRights(ctx, meta);
  await assertPlan(societyId, reportPlanKeys(meta));
  const columns = (body.columns as string[] | undefined) ?? null;
  if (columns) await assertPlan(societyId, [ENT.customReportBuilder]);
  const visibility = (body.visibility as Visibility) ?? 'PRIVATE';
  const roleKeys = await sharing(ctx, visibility, body.sharedRoleKeys as string[] | undefined);
  const v = await reportsSeams().validateParams(
    ctx,
    meta.key,
    {
      params: body.params as Record<string, unknown>,
      columns,
      sortBy: (body.sortBy as string) ?? null,
      sortDir: (body.sortDir as SortDir) ?? null,
    },
    'saved',
  );
  try {
    const row = await sequelize.transaction(async t => {
      await assertNameFree(ctx, String(body.name), null, t);
      await assertCaps(ctx, visibility === 'PRIVATE', true, t);
      const r = await SavedReport.create(
        {
          societyId,
          ownerUserId: userIdOf(ctx),
          name: String(body.name),
          reportKey: meta.key,
          reportVersion: reportDefinition(meta.key)?.version ?? 1,
          paramsJson: v.params,
          columnsJson: v.columns ?? columns,
          sortBy: v.sortBy,
          sortDir: (body.sortDir as SortDir) ?? v.sortDir ?? 'DESC',
          visibility,
          sharedRoleKeysJson: roleKeys,
          createdBy: userIdOf(ctx),
          updatedBy: userIdOf(ctx),
        },
        { transaction: t },
      );
      await audit(
        ctx,
        {
          action: AUDIT.savedCreated,
          entityType: ENTITY.saved,
          entityId: r.id!,
          entityLabel: r.name,
          societyId,
          after: record(r),
        },
        t,
      );
      if (visibility === 'SHARED')
        await audit(
          ctx,
          {
            action: AUDIT.savedShared,
            entityType: ENTITY.saved,
            entityId: r.id!,
            entityLabel: r.name,
            societyId,
            after: { visibility, sharedRoleKeys: roleKeys },
          },
          t,
        );
      return r;
    });
    return toDto(ctx, row);
  } catch (err) {
    if (err instanceof UniqueConstraintError) throw nameTaken();
    throw err;
  }
}

export async function getSaved(ctx: Ctx, id: number): Promise<SavedReportDto> {
  return toDto(ctx, await visibleSaved(ctx, id));
}

export async function updateSaved(ctx: Ctx, id: number, body: Body): Promise<SavedReportDto> {
  const societyId = societyIdOf(ctx);
  try {
    const row = await sequelize.transaction(async t => {
      const r = await SavedReport.findOne({ where: { id, societyId }, transaction: t, lock: t.LOCK.UPDATE });
      if (!r || !canSee(ctx, r)) throw notFound();
      if (r.ownerUserId !== userIdOf(ctx))
        throw new ForbiddenError(ERR.permissionDenied, 'Only the owner can change a saved report');
      if (r.version !== body.version)
        throw new ConflictError(ERR.staleVersion, 'Someone changed this saved report. Reload it.');
      const meta = metaOrThrow(r.reportKey);
      assertReportRights(ctx, meta);
      if (body.columns) await assertPlan(societyId, [ENT.customReportBuilder]);
      const before = record(r);
      const visibility = (body.visibility as Visibility | undefined) ?? r.visibility;
      const roleInput =
        body.sharedRoleKeys !== undefined
          ? (body.sharedRoleKeys as string[] | null)
          : visibility === 'SHARED'
            ? r.sharedRoleKeysJson
            : null;
      const roleKeys = await sharing(ctx, visibility, roleInput);
      const setup = {
        params: (body.params as Record<string, unknown> | undefined) ?? r.paramsJson,
        columns: body.columns !== undefined ? (body.columns as string[] | null) : r.columnsJson,
        sortBy: body.sortBy !== undefined ? (body.sortBy as string | null) : r.sortBy,
        sortDir: (body.sortDir as SortDir | undefined) ?? r.sortDir,
      };
      const v = await reportsSeams().validateParams(ctx, meta.key, setup, 'saved');
      if (body.name !== undefined && body.name !== r.name)
        await assertNameFree(ctx, String(body.name), r.id!, t);
      if (visibility === 'PRIVATE' && r.visibility === 'SHARED') await assertCaps(ctx, true, false, t);
      const shareChanged =
        visibility !== r.visibility ||
        JSON.stringify(roleKeys ?? null) !== JSON.stringify(r.sharedRoleKeysJson ?? null);
      await r.update(
        {
          name: (body.name as string | undefined) ?? r.name,
          paramsJson: v.params,
          columnsJson: setup.columns ? (v.columns ?? setup.columns) : null,
          sortBy: v.sortBy,
          sortDir: setup.sortDir,
          visibility,
          sharedRoleKeysJson: roleKeys,
          reportVersion: reportDefinition(meta.key)?.version ?? r.reportVersion,
          version: r.version + 1,
          updatedBy: userIdOf(ctx),
        },
        { transaction: t },
      );
      await audit(
        ctx,
        {
          action: AUDIT.savedUpdated,
          entityType: ENTITY.saved,
          entityId: r.id!,
          entityLabel: r.name,
          societyId,
          before,
          after: record(r),
        },
        t,
      );
      if (shareChanged)
        await audit(
          ctx,
          {
            action: AUDIT.savedShared,
            entityType: ENTITY.saved,
            entityId: r.id!,
            entityLabel: r.name,
            societyId,
            before: { visibility: before.visibility, sharedRoleKeys: before.sharedRoleKeys },
            after: { visibility, sharedRoleKeys: roleKeys },
          },
          t,
        );
      return r;
    });
    return toDto(ctx, row);
  } catch (err) {
    if (err instanceof UniqueConstraintError) throw nameTaken();
    throw err;
  }
}

export async function deleteSaved(ctx: Ctx, id: number): Promise<void> {
  const societyId = societyIdOf(ctx);
  await sequelize.transaction(async t => {
    const r = await SavedReport.findOne({ where: { id, societyId }, transaction: t, lock: t.LOCK.UPDATE });
    if (!r || (!canSee(ctx, r) && !(r.visibility === 'SHARED' && ctx.permissions?.has(PERM.membersEdit))))
      throw notFound();
    const mine = r.ownerUserId === userIdOf(ctx);
    if (!mine && !(r.visibility === 'SHARED' && ctx.permissions?.has(PERM.membersEdit)))
      throw new ForbiddenError(ERR.permissionDenied, 'Only the owner can delete this saved report');
    await audit(
      ctx,
      {
        action: AUDIT.savedDeleted,
        entityType: ENTITY.saved,
        entityId: r.id!,
        entityLabel: r.name,
        societyId,
        before: record(r),
        reason: mine ? null : PERM.membersEdit,
      },
      t,
    );
    await r.destroy({ transaction: t });
  });
}
