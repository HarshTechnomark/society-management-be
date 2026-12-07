import { Op, type Transaction, type WhereOptions } from 'sequelize';
import type { z } from 'zod';
import { AgendaItem, Meeting, SocietyMember } from '../../models';
import { now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import { ForbiddenError, ValidationError } from '../../utils/errors';
import { pageMeta } from '../../utils/pagination';
import { AUDIT, ENTITY, ERR, LIMITS, NOTIFY, PERM, type ActionStatus } from './governance.constants';
import {
  actionItemNotFound,
  agendaItemNotFound,
  auditGov,
  checkVersion,
  conflict,
  govTx,
  invalidState,
  lockRow,
  meetingNotFound,
  notifyAfterCommit,
  snapshot,
  societyIdOf,
  todayOf,
  unprocessable,
  userIdOf,
} from './governance.shared';
import { assertTransition } from './governance.state';
import { addDaysYmd } from './governance.time';
import type * as s from './governance.conduct.validation';
import { actionViews, userNames } from './governance.conduct.view';
import type { ActionItemView, Page } from './governance.types';

/**
 * Part 22.2: action items (BR-22-39, BR-22-40). The routes of PATCH / complete / cancel / reopen carry `governance.meetings.view`; the service
 * allows the owner (PATCH `note` and complete only) or a `governance.meetings.edit` holder (README D17). README section 3.2.
 */
type I<T extends z.ZodTypeAny> = z.infer<T>;
const n = (v: unknown) => Number(v);
const bump = (row: { version: number }) => n(row.version) + 1;
const OPEN: ActionStatus[] = ['OPEN', 'IN_PROGRESS'];
const view = async (ctx: Ctx, row: AgendaItem, t?: Transaction) => (await actionViews(ctx, [row], t))[0]!;
const canEdit = (ctx: Ctx) => !!ctx.permissions?.has(PERM.meetingsEdit);
const closed = () => conflict(ERR.actionItemClosed, 'This action item is closed');

// ------------------------------------------------------------------ lists
async function list(
  ctx: Ctx,
  where: WhereOptions,
  q: { page: number; limit: number; sortBy?: string; sortOrder?: 'asc' | 'desc' },
): Promise<Page<ActionItemView>> {
  const col = q.sortBy === 'createdAt' ? 'createdAt' : 'dueDate';
  const dir = (q.sortOrder ?? (col === 'dueDate' ? 'asc' : 'desc')).toUpperCase();
  const { rows, count } = await AgendaItem.findAndCountAll({
    where,
    order: [
      [col, dir],
      ['id', dir],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return { data: await actionViews(ctx, rows), pagination: pageMeta(q.page, q.limit, count) };
}
function filters(
  ctx: Ctx,
  q: { status?: ActionStatus[]; overdue?: boolean; ownerUserId?: number; meetingId?: number },
): Record<string | symbol, unknown> {
  const where: Record<string | symbol, unknown> = { societyId: societyIdOf(ctx), kind: 'ACTION' };
  const and: unknown[] = [];
  if (q.status?.length) and.push({ actionStatus: q.status });
  if (q.ownerUserId) where.ownerUserId = q.ownerUserId;
  if (q.meetingId) where.meetingId = q.meetingId;
  if (q.overdue === true) and.push({ actionStatus: OPEN, dueDate: { [Op.lt]: todayOf(ctx) } });
  if (q.overdue === false)
    and.push({ [Op.or]: [{ actionStatus: { [Op.notIn]: OPEN } }, { dueDate: { [Op.gte]: todayOf(ctx) } }] });
  // action items of soft-deleted (draft) meetings never show
  and.push({
    meetingId: {
      [Op.notIn]: Meeting.sequelize!.literal('(SELECT id FROM meetings WHERE deletedAt IS NOT NULL)'),
    },
  });
  if (and.length) where[Op.and] = and;
  return where;
}

export async function listActionItems(ctx: Ctx, q: I<typeof s.actionList>): Promise<Page<ActionItemView>> {
  return list(ctx, filters(ctx, q) as WhereOptions, q);
}
export async function myActionItems(ctx: Ctx, q: I<typeof s.myActionList>): Promise<Page<ActionItemView>> {
  return list(ctx, filters(ctx, { ...q, ownerUserId: userIdOf(ctx) ?? -1 }) as WhereOptions, q);
}

// ------------------------------------------------------------------ writes
/** BR-22-39: the owner is an active member of the society. */
async function assertOwner(societyId: number, userId: number, t: Transaction): Promise<void> {
  const m = await SocietyMember.findOne({ where: { societyId, userId, status: 'ACTIVE' }, transaction: t });
  if (!m)
    throw unprocessable(
      ERR.actionOwnerInvalid,
      'The owner must be an active member of the society',
      'ownerUserId',
    );
}
function assertDue(ctx: Ctx, dueDate: string): void {
  const today = todayOf(ctx);
  if (dueDate < today)
    throw unprocessable(ERR.actionDuePast, 'The due date cannot be in the past', 'dueDate');
  if (dueDate > addDaysYmd(today, LIMITS.actionDueMaxDays))
    throw new ValidationError([
      { field: 'dueDate', message: `The due date must be within ${LIMITS.actionDueMaxDays} days` },
    ]);
}
async function notifyAssigned(
  ctx: Ctx,
  t: Transaction,
  item: AgendaItem,
  meetingNo: string | null,
): Promise<void> {
  notifyAfterCommit(
    t,
    NOTIFY.actionItemAssigned,
    [n(item.ownerUserId)],
    {
      actionItemId: n(item.id),
      title: item.title,
      dueDate: item.dueDate,
      meetingNo: meetingNo ?? '',
      link: `/governance/action-items/${n(item.id)}`,
    },
    ctx,
  );
}

export async function createActionItem(
  ctx: Ctx,
  meetingId: number,
  body: I<typeof s.actionCreate>,
): Promise<ActionItemView> {
  const societyId = societyIdOf(ctx);
  return govTx(async t => {
    const m = await lockRow(Meeting, societyId, meetingId, t, meetingNotFound);
    if (!['IN_PROGRESS', 'ADJOURNED', 'CLOSED'].includes(m.status))
      throw invalidState('Action items are added once the meeting has started');
    await assertOwner(societyId, body.ownerUserId, t);
    assertDue(ctx, body.dueDate);
    if (body.parentItemId) {
      const parent = await AgendaItem.findOne({
        where: { id: body.parentItemId, meetingId, kind: 'AGENDA' },
        transaction: t,
      });
      if (!parent) throw agendaItemNotFound();
    }
    const item = await AgendaItem.create(
      {
        societyId,
        meetingId,
        kind: 'ACTION',
        seq: 0,
        title: body.title,
        parentItemId: body.parentItemId ?? null,
        ownerUserId: body.ownerUserId,
        dueDate: body.dueDate,
        actionStatus: 'OPEN',
        createdBy: userIdOf(ctx),
        updatedBy: userIdOf(ctx),
      },
      { transaction: t },
    );
    await auditGov(ctx, t, {
      action: AUDIT.actionCreated,
      entityType: ENTITY.actionItem,
      entityId: n(item.id),
      entityLabel: item.title,
      after: snapshot(item),
    });
    await notifyAssigned(ctx, t, item, m.meetingNo ?? null);
    return view(ctx, item, t);
  });
}

/** Lock meeting → item (module lock order); `404 ACTION_ITEM_NOT_FOUND` for another society's id or a non-ACTION row. */
async function lockItem(
  ctx: Ctx,
  id: number,
  t: Transaction,
  version?: number,
): Promise<{ m: Meeting; item: AgendaItem }> {
  const societyId = societyIdOf(ctx);
  const probe = await AgendaItem.findOne({ where: { id, societyId, kind: 'ACTION' }, transaction: t });
  if (!probe) throw actionItemNotFound();
  const m = await lockRow(Meeting, societyId, n(probe.meetingId), t, actionItemNotFound);
  const item = await lockRow(AgendaItem, societyId, id, t, actionItemNotFound, { version });
  return { m, item };
}
async function audited(
  ctx: Ctx,
  t: Transaction,
  action: string,
  item: AgendaItem,
  before: unknown,
  reason?: string | null,
) {
  await auditGov(ctx, t, {
    action,
    entityType: ENTITY.actionItem,
    entityId: n(item.id),
    entityLabel: item.title,
    before,
    after: snapshot(item),
    reason: reason ?? null,
  });
}

/**
 * PATCH: title, owner, due date, and a progress `note` (stored in `completionNote`; a note on an OPEN item moves it to IN_PROGRESS,
 * the 6.4 OPEN → IN_PROGRESS step). A new due date resets the reminder guards; a new owner is notified. The route carries
 * `governance.meetings.view`: a `.edit` holder may change everything; the item's owner without `.edit` may send only `note` / `status: 'IN_PROGRESS'`
 * (BR-22-39 "the owner may set IN_PROGRESS"; README D17), else `403 PERMISSION_DENIED`.
 */
export async function patchActionItem(
  ctx: Ctx,
  id: number,
  body: I<typeof s.actionPatch>,
): Promise<ActionItemView> {
  const societyId = societyIdOf(ctx);
  return govTx(async t => {
    const { m, item } = await lockItem(ctx, id, t);
    if (!canEdit(ctx)) {
      if (n(item.ownerUserId) !== userIdOf(ctx))
        throw new ForbiddenError(
          'PERMISSION_DENIED',
          'Only the owner or an editor can update this action item',
        );
      if (body.title !== undefined || body.ownerUserId !== undefined || body.dueDate !== undefined)
        throw new ForbiddenError(
          'PERMISSION_DENIED',
          'The owner can only add a progress note; title, owner and due date need governance.meetings.edit',
        );
    }
    checkVersion(item, body.version);
    if (!OPEN.includes(item.actionStatus!)) throw closed();
    const before = snapshot(item);
    const patch: Record<string, unknown> = { version: bump(item), updatedBy: userIdOf(ctx) };
    if (body.title !== undefined) patch.title = body.title;
    const ownerChanged = body.ownerUserId !== undefined && body.ownerUserId !== n(item.ownerUserId);
    if (ownerChanged) {
      await assertOwner(societyId, body.ownerUserId!, t);
      patch.ownerUserId = body.ownerUserId;
    }
    if (body.dueDate !== undefined && body.dueDate !== item.dueDate) {
      assertDue(ctx, body.dueDate);
      Object.assign(patch, {
        dueDate: body.dueDate,
        lastReminderOn: null,
        lastOverdueNoticeOn: null,
        escalatedAt: null,
      });
    }
    if (body.note !== undefined) {
      patch.completionNote = body.note || null;
      if (body.note && item.actionStatus === 'OPEN') {
        assertTransition('action', 'OPEN', 'IN_PROGRESS');
        patch.actionStatus = 'IN_PROGRESS';
      }
    }
    if (body.status === 'IN_PROGRESS' && item.actionStatus === 'OPEN') {
      assertTransition('action', 'OPEN', 'IN_PROGRESS');
      patch.actionStatus = 'IN_PROGRESS';
    }
    await item.update(patch as never, { transaction: t });
    await audited(ctx, t, AUDIT.actionUpdated, item, before);
    if (ownerChanged) await notifyAssigned(ctx, t, item, m.meetingNo ?? null);
    return view(ctx, item, t);
  });
}

export async function completeActionItem(
  ctx: Ctx,
  id: number,
  body: I<typeof s.actionComplete>,
): Promise<ActionItemView> {
  return govTx(async t => {
    const { item } = await lockItem(ctx, id, t);
    if (!canEdit(ctx) && n(item.ownerUserId) !== userIdOf(ctx))
      throw new ForbiddenError(
        'PERMISSION_DENIED',
        'Only the owner or an editor can complete this action item',
      );
    checkVersion(item, body.version);
    if (!OPEN.includes(item.actionStatus!)) throw closed();
    assertTransition('action', item.actionStatus!, 'DONE');
    const before = snapshot(item);
    await item.update(
      {
        actionStatus: 'DONE',
        completedAt: now(),
        ...(body.completionNote !== undefined ? { completionNote: body.completionNote || null } : {}),
        version: bump(item),
        updatedBy: userIdOf(ctx),
      },
      { transaction: t },
    );
    await audited(ctx, t, AUDIT.actionCompleted, item, before);
    return view(ctx, item, t);
  });
}

export async function cancelActionItem(
  ctx: Ctx,
  id: number,
  body: { reason: string },
): Promise<ActionItemView> {
  return govTx(async t => {
    const { item } = await lockItem(ctx, id, t);
    if (!canEdit(ctx))
      throw new ForbiddenError('PERMISSION_DENIED', 'Only an editor can cancel an action item');
    if (!OPEN.includes(item.actionStatus!)) throw closed();
    assertTransition('action', item.actionStatus!, 'CANCELLED');
    const before = snapshot(item);
    await item.update(
      { actionStatus: 'CANCELLED', cancelReason: body.reason, version: bump(item), updatedBy: userIdOf(ctx) },
      { transaction: t },
    );
    await audited(ctx, t, AUDIT.actionCancelled, item, before, body.reason);
    return view(ctx, item, t);
  });
}

export async function reopenActionItem(ctx: Ctx, id: number): Promise<ActionItemView> {
  return govTx(async t => {
    const { item } = await lockItem(ctx, id, t);
    if (!canEdit(ctx))
      throw new ForbiddenError('PERMISSION_DENIED', 'Only an editor can reopen an action item');
    if (item.actionStatus === 'CANCELLED') throw closed();
    if (item.actionStatus !== 'DONE') throw invalidState('Only a done action item can be reopened');
    assertTransition('action', 'DONE', 'OPEN');
    const before = snapshot(item);
    await item.update(
      {
        actionStatus: 'OPEN',
        completedAt: null,
        lastReminderOn: null,
        lastOverdueNoticeOn: null,
        escalatedAt: null,
        version: bump(item),
        updatedBy: userIdOf(ctx),
      },
      { transaction: t },
    );
    await audited(ctx, t, AUDIT.actionReopened, item, before);
    return view(ctx, item, t);
  });
}

/** Names for the escalation notice (jobs). */
export const ownerNameOf = async (userId: number): Promise<string> =>
  (await userNames([userId])).get(userId) ?? 'Member';
