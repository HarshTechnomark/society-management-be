import { Op, type Transaction } from 'sequelize';
import { ComplianceItem, ComplianceOccurrence, Document } from '../../models';
import { now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import { ValidationError } from '../../utils/errors';
import { entitlements } from '../subscriptions/subscriptions.public';
import {
  emitCounts,
  isOpen,
  liveStatus,
  occurrenceData,
  periodLabelOf,
  statusByDate,
} from './documents.compliance.core';
import {
  AUDIT,
  COMPLIANCE_ITEM_TYPES,
  COMPLIANCE_CATEGORIES,
  ENT,
  ENTITY,
  ITEM_TYPE_META,
  LIMITS,
  NOTIFY,
  OCCURRENCE_STATUSES,
  VERIFY_LOCALLY_TEXT,
  type ComplianceItemType,
} from './documents.constants';
import { addDays, daysBetween } from './documents.calc';
import {
  auditDoc,
  docTx,
  notifyAfterCommit,
  selectRows,
  societyCtx,
  societyIdOf,
  todayOf,
} from './documents.shared';

/**
 * Part 23.5 public API bodies (8.11): `compliance.upsertFromSource`, `closeFromSource`, `completeFromSource` (BR-23-69, BR-23-70),
 * `complianceReports.*` (module 24) and `documentsHooks.onMemberEnded` (BR-23-71). Every write runs in the caller's transaction, is
 * idempotent for the same arguments and audits with the caller as actor.
 */
const SOURCE_KEY = /^[a-z_]{2,40}$/;
const isYmd = (v: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(v) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
const bad = (field: string, message: string) => new ValidationError([{ field, message }]);
const OPEN = ['UPCOMING', 'DUE', 'OVERDUE'];
const actorOf = (ctx: Ctx) => ctx.user?.id ?? null;
/** Runs in `t`, or in its own transaction when the caller passes none. */
const inTx = <T>(t: Transaction | null | undefined, fn: (t: Transaction) => Promise<T>) =>
  t ? fn(t) : docTx(fn);

export interface UpsertFromSourceInput {
  sourceModule: string;
  sourceType: string;
  sourceId: number;
  itemType: string;
  title: string;
  dueDate: string;
  reference?: string | null;
}

/** BR-23-69 `compliance.upsertFromSource`: find or create the SOURCE item and keep one open occurrence on the source's date. */
export async function upsertFromSource(
  ctx: Ctx,
  input: UpsertFromSourceInput,
  t: Transaction | null,
): Promise<{ complianceItemId: number | null }> {
  if (!SOURCE_KEY.test(input.sourceModule)) throw bad('sourceModule', 'Use 2-40 characters a-z and _');
  if (!SOURCE_KEY.test(input.sourceType)) throw bad('sourceType', 'Use 2-40 characters a-z and _');
  if (!Number.isInteger(input.sourceId) || input.sourceId <= 0) throw bad('sourceId', 'Not a valid id');
  if (!(COMPLIANCE_ITEM_TYPES as readonly string[]).includes(input.itemType))
    throw bad('itemType', 'Not a compliance item type');
  const title = (input.title ?? '').trim().slice(0, 150);
  if (title.length < 3) throw bad('title', 'Use 3-150 characters');
  if (!isYmd(input.dueDate)) throw bad('dueDate', 'Not a real date');
  const reference = input.reference?.trim() || null;
  if (reference && reference.length > 60) throw bad('reference', 'Use up to 60 characters');
  const sid = societyIdOf(ctx);
  if (!(await entitlements.isFeatureOn(sid, ENT.complianceCalendar as never)))
    return { complianceItemId: null };
  const itemType = input.itemType as ComplianceItemType;
  return inTx(t, async tx => {
    const today = todayOf(ctx);
    const uid = actorOf(ctx);
    let item = await ComplianceItem.findOne({
      where: {
        societyId: sid,
        sourceModule: input.sourceModule,
        sourceType: input.sourceType,
        sourceId: input.sourceId,
      },
      transaction: tx,
      lock: tx.LOCK.UPDATE,
    });
    let changed = false;
    if (!item) {
      item = await ComplianceItem.create(
        {
          societyId: sid,
          templateKey: null,
          title,
          category: ITEM_TYPE_META[itemType].category,
          itemType,
          recurrence: 'SOURCE',
          anchorDate: null,
          leadDays: 30,
          reminderDays: [30, 7, 1],
          evidenceRequired: true,
          ownerUserId: null,
          backupUserId: null,
          guidance: VERIFY_LOCALLY_TEXT.slice(0, 500),
          verifyLocally: true,
          sourceModule: input.sourceModule,
          sourceType: input.sourceType,
          sourceId: input.sourceId,
          sourceReference: reference,
          status: 'ACTIVE',
          createdBy: uid,
          updatedBy: uid,
        } as never,
        { transaction: tx },
      );
      await auditDoc(ctx, tx, {
        action: AUDIT.complianceItemCreated,
        entityType: ENTITY.complianceItem,
        entityId: item.id,
        entityLabel: item.title,
        after: {
          itemType,
          recurrence: 'SOURCE',
          source: `${input.sourceModule}/${input.sourceType}/${input.sourceId}`,
        },
      });
    } else {
      const before = { title: item.title, sourceReference: item.sourceReference, status: item.status };
      if (item.title !== title || (item.sourceReference ?? null) !== reference || item.status === 'CLOSED') {
        item.title = title;
        item.sourceReference = reference;
        if (item.status === 'CLOSED') {
          item.status = 'ACTIVE';
          item.closedAt = null;
        }
        item.version += 1;
        item.updatedBy = uid;
        await item.save({ transaction: tx });
        await auditDoc(ctx, tx, {
          action: AUDIT.complianceItemUpdated,
          entityType: ENTITY.complianceItem,
          entityId: item.id,
          entityLabel: item.title,
          before,
          after: { title: item.title, sourceReference: item.sourceReference, status: item.status },
        });
        changed = true;
      }
    }
    const occs = await ComplianceOccurrence.findAll({
      where: { itemId: item.id },
      order: [
        ['dueDate', 'ASC'],
        ['id', 'ASC'],
      ],
      transaction: tx,
      lock: tx.LOCK.UPDATE,
    });
    const open = occs.find(o => isOpen(o.status)) ?? null;
    const labelOf = (d: string) => periodLabelOf({ recurrence: 'SOURCE' } as never, d);
    const createOpen = async () => {
      const same = occs.find(o => o.dueDate === input.dueDate);
      if (same) {
        // a row for this date exists: one the source closed is reopened; a completed one stays (nothing to do)
        if (same.status === 'NOT_APPLICABLE' && same.closedBySource) {
          await same.update(
            {
              status: statusByDate(input.dueDate, item!.leadDays, today),
              notApplicableReason: null,
              closedBySource: false,
              escalationLevel: 0,
              lastReminderOffset: null,
              overdueNotifiedAt: null,
              version: same.version + 1,
              updatedBy: uid,
            },
            { transaction: tx },
          );
          return true;
        }
        return false;
      }
      await ComplianceOccurrence.create(
        {
          societyId: sid,
          itemId: item!.id,
          dueDate: input.dueDate,
          periodLabel: labelOf(input.dueDate),
          status: statusByDate(input.dueDate, item!.leadDays, today),
          createdBy: uid,
          updatedBy: uid,
        } as never,
        { transaction: tx },
      );
      return true;
    };
    if (!open) {
      changed = (await createOpen()) || changed;
    } else if (open.dueDate !== input.dueDate) {
      const shift = daysBetween(open.dueDate, input.dueDate);
      if (shift >= LIMITS.sourceRenewalDays) {
        // renewal: the old occurrence is done by the source, a new one opens on the new date
        const prevStatus = liveStatus(open, item.leadDays, today);
        await open.update(
          {
            status: 'COMPLETED',
            completedOn: today,
            completedBy: null,
            completionNote: 'Renewed by source',
            certificateNo: reference,
            closedBySource: true,
            version: open.version + 1,
            updatedBy: uid,
          },
          { transaction: tx },
        );
        await auditDoc(ctx, tx, {
          action: AUDIT.occurrenceCompleted,
          entityType: ENTITY.occurrence,
          entityId: open.id,
          entityLabel: `${item.title} · ${open.periodLabel}`,
          before: { status: prevStatus },
          after: { status: 'COMPLETED', closedBySource: true, renewedTo: input.dueDate },
        });
        await createOpen();
      } else {
        // correction in place (less than 30 days later, or earlier): reminders start again for the new date
        await open.update(
          {
            dueDate: input.dueDate,
            periodLabel: labelOf(input.dueDate),
            status: statusByDate(input.dueDate, item.leadDays, today),
            lastReminderOffset: null,
            overdueNotifiedAt: null,
            escalationLevel: 0,
            version: open.version + 1,
            updatedBy: uid,
          },
          { transaction: tx },
        );
      }
      changed = true;
    }
    if (changed) await emitCounts(sid, today, tx);
    return { complianceItemId: item.id };
  });
}

/** BR-23-70 `compliance.closeFromSource`: item CLOSED, open occurrences NOT_APPLICABLE (closed by source); unknown source → no-op. */
export async function closeFromSource(
  ctx: Ctx,
  input: { sourceModule: string; sourceType: string; sourceId: number },
  t: Transaction | null,
): Promise<void> {
  const sid = societyIdOf(ctx);
  await inTx(t, async tx => {
    const item = await ComplianceItem.findOne({
      where: {
        societyId: sid,
        sourceModule: input.sourceModule,
        sourceType: input.sourceType,
        sourceId: input.sourceId,
      },
      transaction: tx,
      lock: tx.LOCK.UPDATE,
    });
    if (!item) return;
    const open = await ComplianceOccurrence.findAll({
      where: { itemId: item.id, status: OPEN },
      order: [['id', 'ASC']],
      transaction: tx,
      lock: tx.LOCK.UPDATE,
    });
    if (item.status === 'CLOSED' && !open.length) return;
    const uid = actorOf(ctx);
    const from = item.status;
    if (item.status !== 'CLOSED') {
      item.status = 'CLOSED';
      item.closedAt = now();
      item.version += 1;
      item.updatedBy = uid;
      await item.save({ transaction: tx });
    }
    for (const o of open)
      await o.update(
        {
          status: 'NOT_APPLICABLE',
          notApplicableReason: 'Closed by source',
          closedBySource: true,
          version: o.version + 1,
          updatedBy: uid,
        },
        { transaction: tx },
      );
    await auditDoc(ctx, tx, {
      action: AUDIT.complianceItemClosed,
      entityType: ENTITY.complianceItem,
      entityId: item.id,
      entityLabel: item.title,
      before: { status: from },
      after: { status: 'CLOSED', closedOccurrences: open.length, bySource: input.sourceModule },
    });
    await emitCounts(sid, todayOf(ctx), tx);
  });
}

/**
 * BR-23-70 `compliance.completeFromSource` (module 22, AGM): completes the nearest open occurrence of the first ACTIVE item of `itemType`;
 * null when there is none. Idempotent: the same completion again returns the occurrence it completed.
 */
export async function completeFromSource(
  ctx: Ctx,
  input: {
    itemType: string;
    completedOn: string;
    reference?: string;
    evidenceDocumentId?: number;
    note?: string;
    sourceModule: string;
  },
  t: Transaction | null,
): Promise<{ occurrenceId: number } | null> {
  if (!(COMPLIANCE_ITEM_TYPES as readonly string[]).includes(input.itemType))
    throw bad('itemType', 'Not a compliance item type');
  if (!isYmd(input.completedOn)) throw bad('completedOn', 'Not a real date');
  const reference = input.reference?.trim().slice(0, 60) || null;
  const note = input.note?.trim().slice(0, 500) || null;
  const sid = societyIdOf(ctx);
  return inTx(t, async tx => {
    if (input.evidenceDocumentId) {
      const doc = await Document.findOne({
        where: { id: input.evidenceDocumentId, societyId: sid },
        attributes: ['id'],
        transaction: tx,
      });
      if (!doc) throw bad('evidenceDocumentId', 'Not a document of this society');
    }
    const items = await ComplianceItem.findAll({
      where: { societyId: sid, itemType: input.itemType, status: 'ACTIVE' },
      order: [['id', 'ASC']],
      transaction: tx,
    });
    if (!items.length) return null;
    const done = await ComplianceOccurrence.findOne({
      where: {
        itemId: items.map(i => i.id),
        status: 'COMPLETED',
        closedBySource: true,
        completedOn: input.completedOn,
        evidenceDocumentId: input.evidenceDocumentId ?? null,
        certificateNo: reference,
      },
      transaction: tx,
    });
    if (done) return { occurrenceId: done.id };
    const item = await ComplianceItem.findOne({
      where: { id: items[0]!.id },
      transaction: tx,
      lock: tx.LOCK.UPDATE,
    });
    if (!item || item.status !== 'ACTIVE') return null;
    const occ = await ComplianceOccurrence.findOne({
      where: { itemId: item.id, status: OPEN },
      order: [
        ['dueDate', 'ASC'],
        ['id', 'ASC'],
      ],
      transaction: tx,
      lock: tx.LOCK.UPDATE,
    });
    if (!occ) return null;
    const today = todayOf(ctx);
    const from = liveStatus(occ, item.leadDays, today);
    await occ.update(
      {
        status: 'COMPLETED',
        completedOn: input.completedOn,
        completedBy: null,
        completionNote: note,
        certificateNo: reference,
        evidenceDocumentId: input.evidenceDocumentId ?? null,
        closedBySource: true,
        version: occ.version + 1,
        updatedBy: actorOf(ctx),
      },
      { transaction: tx },
    );
    await auditDoc(ctx, tx, {
      action: AUDIT.occurrenceCompleted,
      entityType: ENTITY.occurrence,
      entityId: occ.id,
      entityLabel: `${item.title} · ${occ.periodLabel}`,
      before: { status: from },
      after: {
        status: 'COMPLETED',
        completedOn: input.completedOn,
        closedBySource: true,
        bySource: input.sourceModule,
        evidenceDocumentId: input.evidenceDocumentId ?? null,
      },
    });
    notifyAfterCommit(
      tx,
      NOTIFY.complianceCompleted,
      [{ roleKey: 'secretary' }],
      occurrenceData(occ, item.title),
      { societyId: sid },
    );
    await emitCounts(sid, today, tx);
    return { occurrenceId: occ.id };
  });
}

// ------------------------------------------------------------------ module 24 reports
const LIVE_AS_OF = `CASE WHEN o.status IN ('COMPLETED','NOT_APPLICABLE') THEN o.status
  WHEN o.dueDate < :asOf THEN 'OVERDUE' WHEN DATEDIFF(o.dueDate, :asOf) <= i.leadDays THEN 'DUE' ELSE 'UPCOMING' END`;
/**
 * `complianceReports.status(societyId, asOf, q, opts)`: occurrences with their status as of `asOf` (open rows computed by date), filters
 * `q.status` (one or many), `q.category`, `q.itemType`, `q.from`, `q.to` (due date); paged by `opts.page` / `opts.limit` (default 1 / 50,
 * `limit` 0 = all); `totals` counts every status over the filtered rows.
 */
export async function reportStatus(
  societyId: number,
  asOf: string,
  q: Record<string, unknown>,
  opts: { page?: number; limit?: number },
): Promise<{ rows: object[]; total: number; totals: Record<string, number> }> {
  if (!isYmd(asOf)) throw bad('asOf', 'Not a real date');
  const cond = ['o.societyId = :sid', 'i.deletedAt IS NULL'];
  const rep: Record<string, unknown> = { sid: societyId, asOf };
  const list = (v: unknown) => (Array.isArray(v) ? v : String(v).split(',')).map(String).filter(Boolean);
  if (q.status) {
    const st = list(q.status).filter(x => (OCCURRENCE_STATUSES as readonly string[]).includes(x));
    if (st.length) {
      cond.push(`(${LIVE_AS_OF}) IN (:st)`);
      rep.st = st;
    }
  }
  if (q.category && (COMPLIANCE_CATEGORIES as readonly string[]).includes(String(q.category))) {
    cond.push('i.category = :category');
    rep.category = String(q.category);
  }
  if (q.itemType && (COMPLIANCE_ITEM_TYPES as readonly string[]).includes(String(q.itemType))) {
    cond.push('i.itemType = :itemType');
    rep.itemType = String(q.itemType);
  }
  if (typeof q.from === 'string' && isYmd(q.from)) {
    cond.push('o.dueDate >= :from');
    rep.from = q.from;
  }
  if (typeof q.to === 'string' && isYmd(q.to)) {
    cond.push('o.dueDate <= :to');
    rep.to = q.to;
  }
  const base = `FROM compliance_occurrences o JOIN compliance_items i ON i.id = o.itemId WHERE ${cond.join(' AND ')}`;
  const totalsRows = await selectRows<{ status: string; n: number }>(
    `SELECT (${LIVE_AS_OF}) AS status, COUNT(*) AS n ${base} GROUP BY 1`,
    rep,
  );
  const totals = Object.fromEntries(OCCURRENCE_STATUSES.map(st => [st, 0])) as Record<string, number>;
  for (const r of totalsRows) totals[r.status] = Number(r.n);
  const total = Object.values(totals).reduce((a, b) => a + b, 0);
  const limit = opts.limit === 0 ? null : Math.min(Math.max(Number(opts.limit ?? 50), 1), 1000);
  const page = Math.max(Number(opts.page ?? 1), 1);
  const rows = await selectRows<Record<string, unknown>>(
    `SELECT o.id AS occurrenceId, o.itemId, i.title AS itemTitle, i.itemType, i.category, DATE_FORMAT(o.dueDate, '%Y-%m-%d') AS dueDate,
            o.periodLabel, (${LIVE_AS_OF}) AS status, DATE_FORMAT(o.completedOn, '%Y-%m-%d') AS completedOn, o.certificateNo,
            DATE_FORMAT(o.validUntil, '%Y-%m-%d') AS validUntil, o.evidenceDocumentId, o.escalationLevel, i.ownerUserId,
            DATEDIFF(o.dueDate, :asOf) AS daysLeft
       ${base} ORDER BY o.dueDate ASC, o.id ASC ${limit ? 'LIMIT :limit OFFSET :offset' : ''}`,
    { ...rep, limit, offset: limit ? (page - 1) * limit : 0 },
  );
  return {
    rows: rows.map(r => ({ ...r, daysLeft: Number(r.daysLeft), escalationLevel: Number(r.escalationLevel) })),
    total,
    totals,
  };
}

/** `complianceReports.expiringCount(societyId, withinDays)`: open occurrences due within the days (today included) and overdue ones. */
export async function expiringCount(
  societyId: number,
  withinDays: number,
): Promise<{ expiring: number; overdue: number }> {
  const today = todayOf(await societyCtx(societyId, 'compliance-report'));
  const [r] = await selectRows<{ expiring: number | null; overdue: number | null }>(
    `SELECT SUM(o.dueDate BETWEEN :today AND :until) AS expiring, SUM(o.dueDate < :today) AS overdue
       FROM compliance_occurrences o JOIN compliance_items i ON i.id = o.itemId AND i.deletedAt IS NULL
      WHERE o.societyId = :sid AND o.status IN ('UPCOMING','DUE','OVERDUE') AND i.status <> 'CLOSED'`,
    { sid: societyId, today, until: addDays(today, Math.max(0, Math.floor(withinDays))) },
  );
  return { expiring: Number(r?.expiring ?? 0), overdue: Number(r?.overdue ?? 0) };
}

// ------------------------------------------------------------------ module 03 hook (BR-23-71)
/**
 * `documentsHooks.onMemberEnded(societyId, userId, t)`: the ended member stops owning or backing up items (owner / backup → null, version
 * bumped, audited as the system); the Secretary is told once per item through `compliance.due_soon` for its next open occurrence (section
 * 10 has no dedicated template; README 23.5 note C6).
 */
export async function onMemberEnded(societyId: number, userId: number, t: Transaction): Promise<void> {
  const items = await ComplianceItem.findAll({
    where: { societyId, [Op.or]: [{ ownerUserId: userId }, { backupUserId: userId }] },
    order: [['id', 'ASC']],
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (!items.length) return;
  const ctx = await societyCtx(societyId, 'documents-member-ended');
  const today = todayOf(ctx);
  for (const item of items) {
    const before = { ownerUserId: item.ownerUserId, backupUserId: item.backupUserId };
    if (item.ownerUserId === userId) item.ownerUserId = null;
    if (item.backupUserId === userId) item.backupUserId = null;
    item.version += 1;
    await item.save({ transaction: t });
    await auditDoc(ctx, t, {
      action: AUDIT.complianceItemUpdated,
      entityType: ENTITY.complianceItem,
      entityId: item.id,
      entityLabel: item.title,
      before,
      after: { ownerUserId: item.ownerUserId, backupUserId: item.backupUserId },
      reason: 'Member ended',
    });
    const next = await ComplianceOccurrence.findOne({
      where: { itemId: item.id, status: OPEN },
      order: [['dueDate', 'ASC']],
      transaction: t,
    });
    if (next && item.status !== 'CLOSED')
      notifyAfterCommit(
        t,
        NOTIFY.complianceDueSoon,
        [{ roleKey: 'secretary' }],
        occurrenceData(next, item.title, { daysLeft: daysBetween(today, next.dueDate) }),
        { societyId },
      );
  }
}
