import { Op, type Transaction, type WhereOptions } from 'sequelize';
import type { z } from 'zod';
import { ComplianceItem, ComplianceOccurrence, Document } from '../../models';
import { now } from '../../lib/clock';
import { roundHalfUp } from '../../lib/money';
import type { Ctx } from '../../types/context';
import { ForbiddenError, ValidationError } from '../../utils/errors';
import { entitlements } from '../subscriptions/subscriptions.public';
import { complianceTemplate, COMPLIANCE_TEMPLATES } from './documents.compliance.templates';
import {
  addMonthsClamped,
  assertEligibleOwner,
  emitCounts,
  generateOccurrences,
  isCustom,
  isOpen,
  itemView,
  liveStatus,
  mayComplete,
  occurrenceData,
  occurrenceViews,
  peopleOf,
  regenerate,
} from './documents.compliance.core';
import {
  AUDIT,
  ENT,
  ENTITY,
  ERR,
  FILE_PURPOSE,
  FY_REQUIRED_CATEGORIES,
  ITEM_TYPE_META,
  LIMITS,
  NOTIFY,
  RECURRENCE_MONTHS,
  type ComplianceItemType,
  type Recurrence,
} from './documents.constants';
import { addDays, financialYearOf, retainUntilOf } from './documents.calc';
import { documentsPorts } from './documents.ports';
import {
  auditDoc,
  diff,
  docTx,
  invalidState,
  lengthOf,
  lockRow,
  notFound,
  notifyAfterCommit,
  selectRows,
  snapshot,
  societyIdOf,
  todayOf,
  unprocessable,
  userIdOf,
} from './documents.shared';
import type * as s from './documents.compliance.validation';
import type {
  ComplianceItemDetail,
  ComplianceItemView,
  ComplianceSummary,
  ComplianceTemplateView,
  OccurrenceView,
  Page,
} from './documents.types';

/** Part 23.5 compliance service (BR-23-61..68, BR-23-72; README 3.5). */
type I<T extends z.ZodTypeAny> = z.infer<T>;
export const itemNotFound = notFound('Compliance item');
export const occurrenceNotFound = notFound('Compliance occurrence');
const recurrenceInvalid = (message: string, field = 'anchorDate') =>
  unprocessable(ERR.recurrenceInvalid, message, field);

// ------------------------------------------------------------------ templates
/** `GET /compliance/templates` (7.13). `needsAnchor` is false when the template suggests one (income tax: 31 October). */
export async function listTemplates(_ctx: Ctx): Promise<ComplianceTemplateView[]> {
  return COMPLIANCE_TEMPLATES.map(t => ({
    templateKey: t.templateKey,
    title: t.title,
    itemType: t.itemType,
    category: t.category,
    recurrence: t.recurrence,
    relativeMonths: t.relativeMonths,
    relativeDays: t.relativeDays,
    leadDays: t.leadDays,
    reminderDays: [...t.reminderDays],
    evidenceRequired: t.evidenceRequired,
    needsAnchor: t.needsAnchor && !t.suggestedAnchorMonthDay,
    guidance: t.guidance,
    verifyLocally: true,
    disclaimer: t.disclaimer,
  }));
}

// ------------------------------------------------------------------ items: reads
async function itemViews(items: ComplianceItem[], today: string): Promise<ComplianceItemView[]> {
  if (!items.length) return [];
  const open = await ComplianceOccurrence.findAll({
    where: { itemId: items.map(i => i.id), status: ['UPCOMING', 'DUE', 'OVERDUE'] },
    order: [
      ['dueDate', 'ASC'],
      ['id', 'ASC'],
    ],
  });
  const byItem = new Map<number, ComplianceOccurrence[]>();
  for (const o of open) byItem.set(o.itemId, [...(byItem.get(o.itemId) ?? []), o]);
  const people = await peopleOf(items.flatMap(i => [i.ownerUserId, i.backupUserId]));
  return items.map(i => {
    const rows = byItem.get(i.id) ?? [];
    return itemView(i, people, rows[0] ?? null, rows.length, today);
  });
}

/** `GET /compliance/items` (`ownerUserId` matches the owner or the backup). */
export async function listItems(ctx: Ctx, q: I<typeof s.itemList>): Promise<Page<ComplianceItemView>> {
  const where: Record<string | symbol, unknown> = { societyId: societyIdOf(ctx) };
  if (q.status) where.status = q.status;
  if (q.category) where.category = q.category;
  if (q.itemType) where.itemType = q.itemType;
  if (q.ownerUserId) where[Op.or] = [{ ownerUserId: q.ownerUserId }, { backupUserId: q.ownerUserId }];
  const { rows, count } = await ComplianceItem.findAndCountAll({
    where: where as WhereOptions,
    order: [
      ['title', 'ASC'],
      ['id', 'ASC'],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return {
    data: await itemViews(rows, todayOf(ctx)),
    pagination: { page: q.page, limit: q.limit, total: count, totalPages: Math.ceil(count / q.limit) },
  };
}

/** Detail: occurrences due in the last 365 days, the generated future ones and any older open one. */
async function detailOf(ctx: Ctx, item: ComplianceItem): Promise<ComplianceItemDetail> {
  const today = todayOf(ctx);
  const occ = await ComplianceOccurrence.findAll({
    where: {
      itemId: item.id,
      [Op.or]: [
        { dueDate: { [Op.gte]: addDays(today, -LIMITS.healthWindowDays) } },
        { status: ['UPCOMING', 'DUE', 'OVERDUE'] },
      ],
    },
    order: [
      ['dueDate', 'ASC'],
      ['id', 'ASC'],
    ],
  });
  const [view] = await itemViews([item], today);
  return { ...view!, occurrences: await occurrenceViews(ctx, occ, today, new Map([[item.id, item]])) };
}
async function freshDetail(ctx: Ctx, id: number): Promise<ComplianceItemDetail> {
  const item = await ComplianceItem.findOne({ where: { id, societyId: societyIdOf(ctx) } });
  if (!item) throw itemNotFound();
  return detailOf(ctx, item);
}

/** `GET /compliance/items/:id` */
export const itemDetail = (ctx: Ctx, id: number): Promise<ComplianceItemDetail> => freshDetail(ctx, id);

// ------------------------------------------------------------------ items: writes
/** Next `MM-DD` on or after `today` (7.13 suggested anchor, income tax 31 October). */
const nextMonthDay = (today: string, md: string): string => {
  const d = `${today.slice(0, 4)}-${md}`;
  return d >= today ? d : `${Number(today.slice(0, 4)) + 1}-${md}`;
};
interface Sched {
  recurrence: Recurrence;
  anchorDate: string | null;
  relativeMonths: number | null;
  relativeDays: number | null;
}
/** BR-23-62 / 7.7 `ck_ci_anchor`, `ck_ci_relative`: a complete schedule or `422 RECURRENCE_INVALID`. */
function normaliseSchedule(v: Sched): Sched {
  if (v.recurrence === 'SOURCE') throw recurrenceInvalid('SOURCE is set only by other modules', 'recurrence');
  if (v.recurrence === 'FY_END_RELATIVE') {
    if (v.relativeMonths === null || v.relativeMonths === undefined)
      throw recurrenceInvalid(
        'Give relativeMonths for a schedule after the financial year end',
        'relativeMonths',
      );
    return {
      recurrence: v.recurrence,
      anchorDate: null,
      relativeMonths: v.relativeMonths,
      relativeDays: v.relativeDays ?? 0,
    };
  }
  if (!v.anchorDate) throw recurrenceInvalid('Give the first due date (anchorDate) for this schedule');
  return { recurrence: v.recurrence, anchorDate: v.anchorDate, relativeMonths: null, relativeDays: null };
}

/**
 * Inserts an item and generates its occurrences (route, seed). With `templateKey` the template fills what the body leaves out; a template
 * whose anchor is "chosen by the society" needs `anchorDate` (`422 RECURRENCE_INVALID`). Owners are checked by the caller.
 */
export async function insertItem(
  ctx: Ctx,
  input: I<typeof s.itemCreate>,
  t: Transaction,
): Promise<ComplianceItem> {
  const sid = societyIdOf(ctx);
  const today = todayOf(ctx);
  const tpl = input.templateKey ? complianceTemplate(input.templateKey) : undefined;
  if (input.templateKey && !tpl)
    throw new ValidationError([{ field: 'templateKey', message: 'Not a seeded template' }]);
  const recurrence = (input.recurrence ?? tpl!.recurrence) as Recurrence;
  const sameTplSchedule = !!tpl && recurrence === tpl.recurrence;
  let anchorDate = input.anchorDate ?? null;
  if (!anchorDate && sameTplSchedule && tpl.suggestedAnchorMonthDay)
    anchorDate = nextMonthDay(today, tpl.suggestedAnchorMonthDay);
  const sched = normaliseSchedule({
    recurrence,
    anchorDate,
    relativeMonths: input.relativeMonths ?? (sameTplSchedule ? tpl.relativeMonths : null),
    relativeDays: input.relativeDays ?? (sameTplSchedule ? tpl.relativeDays : null),
  });
  const itemType = (input.itemType ?? tpl!.itemType) as ComplianceItemType;
  const uid = userIdOf(ctx);
  const item = await ComplianceItem.create(
    {
      societyId: sid,
      templateKey: tpl?.templateKey ?? null,
      title: input.title ?? tpl!.title,
      category: input.category ?? tpl?.category ?? ITEM_TYPE_META[itemType].category,
      itemType,
      ...sched,
      leadDays: input.leadDays ?? tpl?.leadDays ?? 30,
      reminderDays: [...(input.reminderDays ?? tpl?.reminderDays ?? [30, 7, 1])].sort((a, b) => b - a),
      evidenceRequired: input.evidenceRequired ?? tpl?.evidenceRequired ?? true,
      ownerUserId: input.ownerUserId ?? null,
      backupUserId: input.backupUserId ?? null,
      guidance: input.guidance ?? tpl?.guidance ?? null,
      verifyLocally: true,
      status: 'ACTIVE',
      createdBy: uid,
      updatedBy: uid,
    } as never,
    { transaction: t },
  );
  const created = await generateOccurrences(item, today, uid, t);
  await auditDoc(ctx, t, {
    action: AUDIT.complianceItemCreated,
    entityType: ENTITY.complianceItem,
    entityId: item.id,
    entityLabel: item.title,
    after: { ...snapshot(item), guidance: lengthOf(item.guidance), occurrencesCreated: created },
  });
  await emitCounts(sid, today, t);
  return item;
}

/** `POST /compliance/items` */
export async function createItem(ctx: Ctx, input: I<typeof s.itemCreate>): Promise<ComplianceItemDetail> {
  const sid = societyIdOf(ctx);
  await assertEligibleOwner(sid, input.ownerUserId, 'ownerUserId');
  await assertEligibleOwner(sid, input.backupUserId, 'backupUserId');
  const item = await docTx(t => insertItem(ctx, input, t));
  return freshDetail(ctx, item.id);
}

const SCHEDULE_KEYS = ['recurrence', 'anchorDate', 'relativeMonths', 'relativeDays'] as const;
/** `PATCH /compliance/items/:id`: a schedule change regenerates the occurrences still UPCOMING (BR-23-63). */
export async function patchItem(
  ctx: Ctx,
  id: number,
  input: I<typeof s.itemPatch>,
): Promise<ComplianceItemDetail> {
  const sid = societyIdOf(ctx);
  if (input.ownerUserId) await assertEligibleOwner(sid, input.ownerUserId, 'ownerUserId');
  if (input.backupUserId) await assertEligibleOwner(sid, input.backupUserId, 'backupUserId');
  await docTx(async t => {
    const item = await lockRow(ComplianceItem, sid, id, t, itemNotFound, { version: input.version });
    if (item.status === 'CLOSED') throw invalidState('This item is closed');
    const before = snapshot(item);
    let scheduleChanged = false;
    if (SCHEDULE_KEYS.some(k => input[k] !== undefined)) {
      if (item.recurrence === 'SOURCE')
        throw recurrenceInvalid('The schedule of this item is managed by another module', 'recurrence');
      const recurrence = (input.recurrence ?? item.recurrence) as Recurrence;
      const toFy = recurrence === 'FY_END_RELATIVE';
      const next = normaliseSchedule({
        recurrence,
        anchorDate: input.anchorDate !== undefined ? input.anchorDate : toFy ? null : item.anchorDate,
        relativeMonths:
          input.relativeMonths !== undefined ? input.relativeMonths : toFy ? item.relativeMonths : null,
        relativeDays: input.relativeDays !== undefined ? input.relativeDays : toFy ? item.relativeDays : null,
      });
      scheduleChanged = SCHEDULE_KEYS.some(k => (item[k] ?? null) !== next[k]);
      Object.assign(item, next);
    }
    const owner = input.ownerUserId !== undefined ? input.ownerUserId : item.ownerUserId;
    const backup = input.backupUserId !== undefined ? input.backupUserId : item.backupUserId;
    if (owner && backup && owner === backup)
      throw new ValidationError([
        { field: 'backupUserId', message: 'The backup must differ from the owner' },
      ]);
    for (const k of ['title', 'category', 'itemType', 'leadDays', 'evidenceRequired', 'guidance'] as const)
      if (input[k] !== undefined) (item as unknown as Record<string, unknown>)[k] = input[k];
    if (input.reminderDays) item.reminderDays = [...input.reminderDays].sort((a, b) => b - a);
    item.ownerUserId = owner ?? null;
    item.backupUserId = backup ?? null;
    const d = diff(before, snapshot(item));
    if (!Object.keys(d.after).length) return;
    item.version += 1;
    item.updatedBy = userIdOf(ctx);
    await item.save({ transaction: t });
    const today = todayOf(ctx);
    if (scheduleChanged) await regenerate(item, today, userIdOf(ctx), t);
    if ('guidance' in d.after) {
      d.before.guidance = lengthOf(d.before.guidance as string | null);
      d.after.guidance = lengthOf(d.after.guidance as string | null);
    }
    await auditDoc(ctx, t, {
      action: AUDIT.complianceItemUpdated,
      entityType: ENTITY.complianceItem,
      entityId: item.id,
      entityLabel: item.title,
      before: d.before,
      after: { ...d.after, ...(scheduleChanged ? { regenerated: true } : {}) },
    });
    await emitCounts(sid, today, t);
  });
  return freshDetail(ctx, id);
}

async function setItemStatus(
  ctx: Ctx,
  id: number,
  input: I<typeof s.itemState>,
  action: 'pause' | 'resume' | 'close',
): Promise<ComplianceItemDetail> {
  const sid = societyIdOf(ctx);
  await docTx(async t => {
    const item = await lockRow(ComplianceItem, sid, id, t, itemNotFound, { version: input.version });
    const today = todayOf(ctx);
    const uid = userIdOf(ctx);
    const from = item.status;
    if (action === 'pause') {
      if (from !== 'ACTIVE') throw invalidState('Only an active item can be paused');
      item.status = 'PAUSED';
    } else if (action === 'resume') {
      if (from !== 'PAUSED') throw invalidState('Only a paused item can be resumed');
      item.status = 'ACTIVE';
    } else {
      if (!isCustom(item))
        throw invalidState('Only a custom item can be closed; pause a template or source item instead');
      if (from === 'CLOSED') throw invalidState('This item is already closed');
      item.status = 'CLOSED';
      item.closedAt = now();
    }
    item.version += 1;
    item.updatedBy = uid;
    await item.save({ transaction: t });
    let closedOccurrences = 0;
    if (action === 'resume') await generateOccurrences(item, today, uid, t);
    if (action === 'close') {
      const reason = (input.reason ? `Item closed: ${input.reason}` : 'Item closed').slice(
        0,
        LIMITS.reasonMax,
      );
      const open = await ComplianceOccurrence.findAll({
        where: { itemId: item.id, status: ['UPCOMING', 'DUE', 'OVERDUE'] },
        order: [['id', 'ASC']],
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      for (const o of open)
        await o.update(
          { status: 'NOT_APPLICABLE', notApplicableReason: reason, version: o.version + 1, updatedBy: uid },
          { transaction: t },
        );
      closedOccurrences = open.length;
    }
    await auditDoc(ctx, t, {
      action:
        action === 'pause'
          ? AUDIT.complianceItemPaused
          : action === 'resume'
            ? AUDIT.complianceItemResumed
            : AUDIT.complianceItemClosed,
      entityType: ENTITY.complianceItem,
      entityId: item.id,
      entityLabel: item.title,
      before: { status: from },
      after: { status: item.status, ...(action === 'close' ? { closedOccurrences } : {}) },
      reason: input.reason ?? null,
    });
    await emitCounts(sid, today, t);
  });
  return freshDetail(ctx, id);
}
/** `POST /compliance/items/:id/pause` (no reminders, escalation or generation while paused). */
export const pauseItem = (ctx: Ctx, id: number, input: I<typeof s.itemState>) =>
  setItemStatus(ctx, id, input, 'pause');
/** `POST /compliance/items/:id/resume` (generates what is missing). */
export const resumeItem = (ctx: Ctx, id: number, input: I<typeof s.itemState>) =>
  setItemStatus(ctx, id, input, 'resume');
/** `POST /compliance/items/:id/close`: custom items only (no template, no source); open occurrences become NOT_APPLICABLE. */
export const closeItem = (ctx: Ctx, id: number, input: I<typeof s.itemState>) =>
  setItemStatus(ctx, id, input, 'close');

// ------------------------------------------------------------------ occurrences: reads
/** Computed status in SQL (BR-23-64 "computed on read"); `o` occurrences, `i` items. */
export const LIVE_STATUS_SQL = `CASE WHEN o.status IN ('COMPLETED','NOT_APPLICABLE') THEN o.status
  WHEN o.dueDate < :today THEN 'OVERDUE' WHEN DATEDIFF(o.dueDate, :today) <= i.leadDays THEN 'DUE' ELSE 'UPCOMING' END`;

/** `GET /compliance/occurrences` (`status` filters the computed status; `ownerUserId` matches the owner or the backup). */
export async function listOccurrences(
  ctx: Ctx,
  q: I<typeof s.occurrenceList>,
): Promise<Page<OccurrenceView>> {
  const sid = societyIdOf(ctx);
  const today = todayOf(ctx);
  const cond = ['o.societyId = :sid', 'i.deletedAt IS NULL'];
  const rep: Record<string, unknown> = { sid, today };
  if (q.status) {
    cond.push(`(${LIVE_STATUS_SQL}) IN (:statuses)`);
    rep.statuses = q.status;
  }
  if (q.category) {
    cond.push('i.category = :category');
    rep.category = q.category;
  }
  if (q.itemId) {
    cond.push('o.itemId = :itemId');
    rep.itemId = q.itemId;
  }
  if (q.from) {
    cond.push('o.dueDate >= :from');
    rep.from = q.from;
  }
  if (q.to) {
    cond.push('o.dueDate <= :to');
    rep.to = q.to;
  }
  if (q.ownerUserId) {
    cond.push('(i.ownerUserId = :owner OR i.backupUserId = :owner)');
    rep.owner = q.ownerUserId;
  }
  const where = cond.join(' AND ');
  const from = 'FROM compliance_occurrences o JOIN compliance_items i ON i.id = o.itemId';
  const [cnt] = await selectRows<{ n: number }>(`SELECT COUNT(*) AS n ${from} WHERE ${where}`, rep);
  const dir = q.sortOrder === 'desc' ? 'DESC' : 'ASC';
  const ids = await selectRows<{ id: number }>(
    `SELECT o.id ${from} WHERE ${where} ORDER BY o.dueDate ${dir}, o.id ${dir} LIMIT :limit OFFSET :offset`,
    { ...rep, limit: q.limit, offset: (q.page - 1) * q.limit },
  );
  const rows = ids.length
    ? await ComplianceOccurrence.findAll({ where: { id: ids.map(r => Number(r.id)) } })
    : [];
  const byId = new Map(rows.map(r => [r.id, r]));
  const ordered = ids.map(r => byId.get(Number(r.id))).filter((r): r is ComplianceOccurrence => !!r);
  const total = Number(cnt?.n ?? 0);
  return {
    data: await occurrenceViews(ctx, ordered, today),
    pagination: { page: q.page, limit: q.limit, total, totalPages: Math.ceil(total / q.limit) },
  };
}

async function occurrenceViewOf(ctx: Ctx, id: number): Promise<OccurrenceView> {
  const o = await ComplianceOccurrence.findOne({ where: { id, societyId: societyIdOf(ctx) } });
  if (!o) throw occurrenceNotFound();
  const item = await ComplianceItem.findOne({ where: { id: o.itemId } });
  if (!item) throw occurrenceNotFound();
  const [v] = await occurrenceViews(ctx, [o], todayOf(ctx), new Map([[item.id, item]]));
  return v!;
}
/** `GET /compliance/occurrences/:id` */
export const occurrenceDetail = (ctx: Ctx, id: number): Promise<OccurrenceView> => occurrenceViewOf(ctx, id);

// ------------------------------------------------------------------ occurrences: writes
/** Item then occurrence, both `FOR UPDATE` (parent first); `404 NOT_FOUND` for another society or a deleted item. */
async function lockPair(
  ctx: Ctx,
  id: number,
  version: number,
  t: Transaction,
): Promise<{ item: ComplianceItem; occ: ComplianceOccurrence }> {
  const sid = societyIdOf(ctx);
  const peek = await ComplianceOccurrence.findOne({
    where: { id, societyId: sid },
    attributes: ['itemId'],
    transaction: t,
  });
  if (!peek) throw occurrenceNotFound();
  const item = await lockRow(ComplianceItem, sid, peek.itemId, t, occurrenceNotFound);
  const occ = await lockRow(ComplianceOccurrence, sid, id, t, occurrenceNotFound, { version });
  return { item, occ };
}

/**
 * BR-23-67 `POST /compliance/occurrences/:id/complete` (README D19: `.edit`, or `.view` plus owner / backup). The evidence files are linked to
 * the occurrence and filed in the COMPLIANCE folder through the 23.1 seam (one document, the files as versions 1..n in order); `validUntil`
 * is set on that document; on a periodic item `validUntil` becomes the new anchor and the UPCOMING occurrences are regenerated.
 */
export async function completeOccurrence(
  ctx: Ctx,
  id: number,
  input: I<typeof s.occurrenceComplete>,
): Promise<OccurrenceView> {
  const sid = societyIdOf(ctx);
  const today = todayOf(ctx);
  await docTx(async t => {
    const { item, occ } = await lockPair(ctx, id, input.version, t);
    if (!mayComplete(ctx, item))
      throw new ForbiddenError('PERMISSION_DENIED', 'Only the owner or backup of this item can complete it');
    if (item.status === 'CLOSED') throw invalidState('This item is closed');
    if (!isOpen(occ.status)) throw invalidState('This occurrence is already final');
    if (input.completedOn > today || input.completedOn < addDays(occ.dueDate, -LIMITS.completionBackDays))
      throw unprocessable(
        ERR.completionDateInvalid,
        'The completion date cannot be in the future or more than 365 days before the due date',
        'completedOn',
      );
    if (input.validUntil && input.validUntil <= input.completedOn)
      throw new ValidationError([
        { field: 'validUntil', message: 'Valid until must be after the completion date' },
      ]);
    const files = input.evidenceFileIds ?? [];
    if (item.evidenceRequired && !files.length)
      throw unprocessable(ERR.evidenceRequired, 'Attach at least one evidence file', 'evidenceFileIds');
    let evidenceDocumentId: number | null = null;
    if (files.length) {
      const p = documentsPorts();
      await p.files.link(ctx, files, FILE_PURPOSE.document, 'compliance_occurrence', occ.id, t, {
        field: 'evidenceFileIds',
      });
      const category = ITEM_TYPE_META[item.itemType].evidenceCategory;
      // the financial year the obligation belongs to: FY_END_RELATIVE from its offset (AGM 30 Sep 2026 → 2025-26); otherwise the year
      // that ended before the due date (income tax 31 Oct 2026 → 2025-26)
      const fy = !FY_REQUIRED_CATEGORIES.includes(category)
        ? undefined
        : item.recurrence === 'FY_END_RELATIVE'
          ? financialYearOf(
              addMonthsClamped(
                addDays(occ.dueDate, -(item.relativeDays ?? 0)),
                -((item.relativeMonths ?? 0) + 1),
              ),
            )
          : financialYearOf(addMonthsClamped(occ.dueDate, -7));
      for (const fileId of files) {
        const out = await p.library.fileFromSource(
          ctx,
          {
            sourceModule: 'compliance',
            sourceType: 'occurrence',
            sourceId: occ.id,
            folderKey: 'COMPLIANCE',
            title: `${item.title} · ${occ.periodLabel}`.slice(0, LIMITS.titleMax),
            category,
            fileId,
            ...(fy ? { financialYear: fy } : {}),
            changeNote: 'Compliance evidence',
          },
          t,
        );
        evidenceDocumentId = out.documentId;
      }
      if (evidenceDocumentId && input.validUntil) {
        const doc = await Document.findOne({
          where: { id: evidenceDocumentId, societyId: sid },
          transaction: t,
        });
        if (doc)
          await doc.update(
            {
              validUntil: input.validUntil,
              retainUntil: retainUntilOf({
                category,
                financialYear: (doc as unknown as { financialYear: string | null }).financialYear,
                validUntil: input.validUntil,
                createdOn: today,
              }),
            } as never,
            { transaction: t },
          );
      }
    }
    const uid = userIdOf(ctx);
    const from = liveStatus(occ, item.leadDays, today);
    await occ.update(
      {
        status: 'COMPLETED',
        completedOn: input.completedOn,
        completedBy: uid,
        completionNote: input.note ?? null,
        certificateNo: input.certificateNo ?? null,
        validUntil: input.validUntil ?? null,
        evidenceDocumentId,
        version: occ.version + 1,
        updatedBy: uid,
      },
      { transaction: t },
    );
    let reanchored = false;
    if (input.validUntil && RECURRENCE_MONTHS[item.recurrence] && item.status === 'ACTIVE') {
      item.anchorDate = input.validUntil;
      item.version += 1;
      item.updatedBy = uid;
      await item.save({ transaction: t });
      await regenerate(item, today, uid, t);
      reanchored = true;
    }
    await auditDoc(ctx, t, {
      action: AUDIT.occurrenceCompleted,
      entityType: ENTITY.occurrence,
      entityId: occ.id,
      entityLabel: `${item.title} · ${occ.periodLabel}`,
      before: { status: from },
      after: {
        status: 'COMPLETED',
        completedOn: input.completedOn,
        validUntil: input.validUntil ?? null,
        evidenceFiles: files.length,
        evidenceDocumentId,
        noteLength: lengthOf(input.note),
        ...(reanchored ? { itemAnchorDate: input.validUntil } : {}),
      },
    });
    notifyAfterCommit(
      t,
      NOTIFY.complianceCompleted,
      [{ roleKey: 'secretary' }],
      occurrenceData(occ, item.title),
      ctx,
    );
    await emitCounts(sid, today, t);
  });
  return occurrenceViewOf(ctx, id);
}

/** BR-23-68 `POST /compliance/occurrences/:id/not-applicable` (UPCOMING, DUE or OVERDUE; final). */
export async function markNotApplicable(
  ctx: Ctx,
  id: number,
  input: I<typeof s.occurrenceNotApplicable>,
): Promise<OccurrenceView> {
  const sid = societyIdOf(ctx);
  const today = todayOf(ctx);
  await docTx(async t => {
    const { item, occ } = await lockPair(ctx, id, input.version, t);
    if (!isOpen(occ.status)) throw invalidState('This occurrence is already final');
    const from = liveStatus(occ, item.leadDays, today);
    await occ.update(
      {
        status: 'NOT_APPLICABLE',
        notApplicableReason: input.reason,
        version: occ.version + 1,
        updatedBy: userIdOf(ctx),
      },
      { transaction: t },
    );
    await auditDoc(ctx, t, {
      action: AUDIT.occurrenceNotApplicable,
      entityType: ENTITY.occurrence,
      entityId: occ.id,
      entityLabel: `${item.title} · ${occ.periodLabel}`,
      before: { status: from },
      after: { status: 'NOT_APPLICABLE' },
      reason: input.reason,
    });
    await emitCounts(sid, today, t);
  });
  return occurrenceViewOf(ctx, id);
}

// ------------------------------------------------------------------ summary and health score (BR-23-72)
/** BR-23-72 over `[today − 365, today]`, NOT_APPLICABLE excluded; null score when nothing is eligible. */
export async function healthScore(
  societyId: number,
  today: string,
): Promise<{ score: number | null; eligible: number; onTime: number; late: number }> {
  const [r] = await selectRows<{ eligible: number; onTime: number | null; late: number | null }>(
    `SELECT COUNT(*) AS eligible,
            SUM(o.status = 'COMPLETED' AND o.completedOn <= o.dueDate) AS onTime,
            SUM(o.status = 'COMPLETED' AND o.completedOn > o.dueDate) AS late
       FROM compliance_occurrences o JOIN compliance_items i ON i.id = o.itemId AND i.deletedAt IS NULL
      WHERE o.societyId = :sid AND o.status <> 'NOT_APPLICABLE' AND o.dueDate BETWEEN :from AND :today`,
    { sid: societyId, from: addDays(today, -LIMITS.healthWindowDays), today },
  );
  const eligible = Number(r?.eligible ?? 0);
  const onTime = Number(r?.onTime ?? 0);
  const late = Number(r?.late ?? 0);
  return {
    score: eligible ? roundHalfUp(100 * (2 * onTime + late), 2 * eligible) : null,
    eligible,
    onTime,
    late,
  };
}

/** `GET /compliance/summary`: open counts by computed status (items not CLOSED), completions of 365 days, score (Premium), next 5 due. */
export async function summary(ctx: Ctx): Promise<ComplianceSummary> {
  const sid = societyIdOf(ctx);
  const today = todayOf(ctx);
  const [c] = await selectRows<{
    upcoming: number | null;
    due: number | null;
    overdue: number | null;
    done: number | null;
  }>(
    `SELECT SUM((${LIVE_STATUS_SQL}) = 'UPCOMING') AS upcoming,
            SUM((${LIVE_STATUS_SQL}) = 'DUE') AS due,
            SUM((${LIVE_STATUS_SQL}) = 'OVERDUE') AS overdue,
            SUM(o.status = 'COMPLETED' AND o.completedOn >= :from) AS done
       FROM compliance_occurrences o JOIN compliance_items i ON i.id = o.itemId AND i.deletedAt IS NULL
      WHERE o.societyId = :sid AND i.status <> 'CLOSED'`,
    { sid, today, from: addDays(today, -LIMITS.healthWindowDays) },
  );
  const nextIds = await selectRows<{ id: number }>(
    `SELECT o.id FROM compliance_occurrences o JOIN compliance_items i ON i.id = o.itemId AND i.deletedAt IS NULL
      WHERE o.societyId = :sid AND o.status IN ('UPCOMING','DUE','OVERDUE') AND i.status <> 'CLOSED'
      ORDER BY o.dueDate ASC, o.id ASC LIMIT 5`,
    { sid },
  );
  const rows = nextIds.length
    ? await ComplianceOccurrence.findAll({ where: { id: nextIds.map(r => Number(r.id)) } })
    : [];
  rows.sort((a, b) => (a.dueDate === b.dueDate ? a.id - b.id : a.dueDate < b.dueDate ? -1 : 1));
  const withScore = await entitlements.isFeatureOn(sid, ENT.healthScore as never, 'read');
  const h = withScore ? await healthScore(sid, today) : null;
  return {
    upcoming: Number(c?.upcoming ?? 0),
    due: Number(c?.due ?? 0),
    overdue: Number(c?.overdue ?? 0),
    completedLast365: Number(c?.done ?? 0),
    score: h ? h.score : null,
    scoreBreakdown: h ? { eligible: h.eligible, onTime: h.onTime, late: h.late } : null,
    nextDue: await occurrenceViews(ctx, rows, today),
  };
}
