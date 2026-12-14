import { Op, literal, type Model, type ModelStatic, type Transaction, type WhereOptions } from 'sequelize';
import { sequelize } from '../../models';
import { systemCtx, type Ctx } from '../../types/context';
import { PERM } from './community.constants';
import { has, isModerator, societyIdOf, userIdOf } from './community.access';
import { notFound } from './community.errors';
import { visibleTo, type VisibleKind } from './community.visibility';

/** Part C helpers shared by the listings, groups and lost and found services. */

export const escapeSql = (v: string): string => sequelize.escape(v);
/** `LIKE` prefix with `%` and `_` escaped. */
export const likePrefix = (v: string): string => `${v.replace(/[\\%_]/g, c => `\\${c}`)}%`;

/**
 * One row the caller may open (BR-26-1, 13.1): resident scope with own rows in any status, or the moderator scope for holders of
 * `community.posts.view`. Out of scope is `404 NOT_FOUND`. With `t` the row is read `FOR UPDATE`.
 */
export async function findVisible<T extends Model>(
  ctx: Ctx,
  model: ModelStatic<T>,
  kind: VisibleKind,
  id: number,
  t?: Transaction,
): Promise<T> {
  const scope = isModerator(ctx)
    ? visibleTo(ctx, kind, { mode: 'moderator' })
    : visibleTo(ctx, kind, { own: 'any' });
  const row = await model.findOne({
    where: { [Op.and]: [{ id }, scope] } as WhereOptions,
    ...(t ? { transaction: t, lock: t.LOCK.UPDATE } : {}),
  });
  if (!row) throw notFound();
  return row;
}

/** `ORDER BY` direction. */
export const dir = (d: string | undefined, fallback: 'ASC' | 'DESC'): 'ASC' | 'DESC' =>
  d ? (d.toUpperCase() as 'ASC' | 'DESC') : fallback;

/** A system context for jobs and hooks of one society (audit actor `system`, no user). */
export function jobCtx(societyId: number, requestId = 'community-job'): Ctx {
  return {
    ...systemCtx(requestId),
    society: { id: societyId, name: '', status: 'ACTIVE', timezone: 'Asia/Kolkata', planKey: '' },
    permissions: new Set<string>(),
    unitIds: [],
    unitLinks: [],
  };
}

export const me = (ctx: Ctx): number => userIdOf(ctx);
export const sid = (ctx: Ctx): number => societyIdOf(ctx);
export const canEditPosts = (ctx: Ctx): boolean => has(ctx, PERM.postsEdit);

/** A literal that is always true (for empty `Op.and` lists). */
export const TRUE = literal('1 = 1');

/** Changed keys of `next` compared with `prev` (audit `before` / `after` hold changed fields only, 9.3). */
export function changed(
  prev: Record<string, unknown>,
  next: Record<string, unknown>,
): { before: Record<string, unknown>; after: Record<string, unknown> } {
  const before: Record<string, unknown> = {};
  const after: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(next)) {
    if (v === undefined) continue;
    if (JSON.stringify(prev[k] ?? null) !== JSON.stringify(v ?? null)) {
      before[k] = prev[k] ?? null;
      after[k] = v;
    }
  }
  return { before, after };
}
