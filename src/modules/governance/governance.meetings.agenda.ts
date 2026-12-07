import type { Transaction } from 'sequelize';
import type { z } from 'zod';
import { now } from '../../lib/clock';
import { AgendaItem, type Meeting } from '../../models';
import type { Ctx } from '../../types/context';
import { AUDIT, ENTITY, ERR, LIMITS, NOTIFY } from './governance.constants';
import {
  assertMember,
  attendeesOf,
  enqueueNoticeRender,
  fieldError,
  insertStandardAgenda,
  liveAgenda,
  meetingOf,
  n,
  notifyInvitees,
} from './governance.meetings.core';
import type * as s from './governance.meetings.validation';
import { actionItemViews, agendaViews } from './governance.meetings.views';
import { agendaAmendmentAllowed, noticeDaysFor, stripHtml } from './governance.rules';
import {
  agendaItemNotFound,
  auditGov,
  checkVersion,
  conflict,
  execRows,
  governanceSettings,
  govTx,
  invalidState,
  selectRows,
  snapshot,
  todayOf,
  tzOf,
  unprocessable,
  userIdOf,
} from './governance.shared';
import { localDateOf } from './governance.time';
import { governancePorts } from './governance.ports';
import type { ActionItemView, AgendaItemView } from './governance.types';

/**
 * Part 22.1 agenda builder (8.3, BR-22-7, BR-22-23, BR-22-24). Items are `agenda_items` rows with `kind = 'AGENDA'`; `seq` runs 1…n without
 * gaps (moves go through `seq + 1000` so `uq_ai_seq` never clashes). After publish every change is a corrigendum: `addedAfterPublish`,
 * `meetings.agendaRevision + 1`, `governance.meeting_corrigendum`, the notice PDF re-rendered; an AGM / SGM item may be added or re-worded
 * only while the notice days still remain (`422 AGENDA_AMENDMENT_TOO_LATE`).
 */
type I<T extends z.ZodTypeAny> = z.infer<T>;
const SHIFT = 1000;
const clean = (v: string | null | undefined) =>
  v === undefined ? undefined : v === null ? null : stripHtml(v);

/** Structural agenda changes: DRAFT, or PUBLISHED before the start. */
function assertStructural(m: Meeting): void {
  if (m.status === 'DRAFT') return;
  if (m.status === 'PUBLISHED' && new Date(m.scheduledStartAt) > now()) return;
  throw invalidState('The agenda can be changed only until the meeting starts');
}
/** BR-22-7: adding or re-wording an AGM / SGM item needs the notice days still remaining. */
async function assertAmendable(ctx: Ctx, m: Meeting): Promise<void> {
  if (m.status !== 'PUBLISHED') return;
  const days =
    m.noticeDaysRequired ??
    noticeDaysFor(m.meetingType, !!m.parentMeetingId, await governanceSettings(m.societyId));
  if (
    !agendaAmendmentAllowed(
      m.meetingType,
      todayOf(ctx),
      localDateOf(new Date(m.scheduledStartAt), tzOf(ctx)),
      days,
    )
  )
    throw unprocessable(
      ERR.agendaAmendmentTooLate,
      `Too late to amend the agenda: fewer than ${days} clear days remain before the meeting`,
    );
}
/** After-publish corrigendum (BR-22-7): revision + 1, audit, notify every invitee, re-render the notice. */
async function corrigendum(
  ctx: Ctx,
  m: Meeting,
  t: Transaction,
  what: Record<string, unknown>,
): Promise<void> {
  if (m.status !== 'PUBLISHED') return;
  const revision = n(m.agendaRevision) + 1;
  await m.update({ agendaRevision: revision, version: n(m.version) + 1, updatedBy: userIdOf(ctx) } as never, {
    transaction: t,
  });
  await auditGov(ctx, t, {
    action: AUDIT.meetingCorrigendum,
    entityType: ENTITY.meeting,
    entityId: n(m.id),
    entityLabel: m.meetingNo,
    after: { agendaRevision: revision, ...what },
  });
  notifyInvitees(
    t,
    ctx,
    NOTIFY.meetingCorrigendum,
    m,
    await attendeesOf(n(m.id), t),
    null,
    `meeting-corrigendum:${n(m.id)}:${revision}`,
  );
  enqueueNoticeRender(t, m, revision);
}
async function itemOf(m: Meeting, itemId: number, t: Transaction, version?: number): Promise<AgendaItem> {
  const item = await AgendaItem.findOne({
    where: { id: itemId, meetingId: m.id, societyId: m.societyId, kind: 'AGENDA' },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (!item) throw agendaItemNotFound();
  if (version !== undefined) checkVersion({ version: n(item.version) }, version);
  return item;
}
/** Moves `seq` of live items at or after `from` by `delta` (through `+1000`, BR-22-23). */
async function shiftSeq(meetingId: number, from: number, delta: number, t: Transaction): Promise<void> {
  const live = `meetingId = :meetingId AND kind = 'AGENDA' AND deletedAt IS NULL`;
  await execRows(
    `UPDATE agenda_items SET seq = seq + ${SHIFT} WHERE ${live} AND seq >= :from AND seq < ${SHIFT}`,
    { meetingId, from },
    t,
  );
  await execRows(
    `UPDATE agenda_items SET seq = seq - ${SHIFT} + :delta, version = version + 1 WHERE ${live} AND seq >= ${SHIFT}`,
    { meetingId, delta },
    t,
  );
}
async function linkFiles(ctx: Ctx, item: AgendaItem, fileIds: number[], t: Transaction): Promise<void> {
  if (fileIds.length)
    await governancePorts().files.link(ctx, fileIds, 'agenda_item', n(item.id), t, 'attachmentFileIds');
}
async function views(item: AgendaItem): Promise<AgendaItemView> {
  return (await agendaViews([item]))[0]!;
}
async function allViews(meetingId: number): Promise<{ items: AgendaItemView[] }> {
  return { items: await agendaViews(await liveAgenda(meetingId)) };
}

// ------------------------------------------------------------------ read
export async function getAgenda(
  ctx: Ctx,
  id: number,
): Promise<{ items: AgendaItemView[]; actionItems: ActionItemView[]; agendaRevision: number }> {
  const m = await meetingOf(ctx, id);
  const actions = await AgendaItem.findAll({
    where: { meetingId: m.id, kind: 'ACTION' },
    order: [
      ['dueDate', 'ASC'],
      ['id', 'ASC'],
    ],
  });
  return {
    ...(await allViews(n(m.id))),
    actionItems: await actionItemViews(m, actions, todayOf(ctx)),
    agendaRevision: n(m.agendaRevision ?? 0),
  };
}

// ------------------------------------------------------------------ add (8.3)
export async function addAgendaItem(
  ctx: Ctx,
  id: number,
  body: I<typeof s.agendaCreate>,
): Promise<AgendaItemView> {
  const item = await govTx(async t => {
    const m = await meetingOf(ctx, id, { t, lock: true });
    assertStructural(m);
    await assertAmendable(ctx, m);
    const count = (await liveAgenda(n(m.id), t)).length;
    if (count >= LIMITS.agendaItemsMax)
      throw unprocessable(
        ERR.agendaLimitReached,
        `A meeting has at most ${LIMITS.agendaItemsMax} agenda items`,
      );
    await assertMember(m.societyId, body.presenterUserId, 'presenterUserId', t);
    const seq = body.seq && body.seq <= count ? body.seq : count + 1;
    if (seq <= count) await shiftSeq(n(m.id), seq, 1, t);
    const by = userIdOf(ctx);
    const row = await AgendaItem.create(
      {
        societyId: m.societyId,
        meetingId: m.id,
        kind: 'AGENDA',
        seq,
        title: stripHtml(body.title),
        description: clean(body.description) ?? null,
        presenterUserId: body.presenterUserId ?? null,
        requiresResolution: !!body.requiresResolution,
        resolutionKind: body.requiresResolution ? body.resolutionKind! : null,
        draftResolutionText: body.requiresResolution ? clean(body.draftResolutionText)! : null,
        attachmentFileIds: body.attachmentFileIds?.length ? body.attachmentFileIds : null,
        durationMinutes: body.durationMinutes ?? null,
        addedAfterPublish: m.status === 'PUBLISHED',
        createdBy: by,
        updatedBy: by,
      } as never,
      { transaction: t },
    );
    await linkFiles(ctx, row, body.attachmentFileIds ?? [], t);
    await auditGov(ctx, t, {
      action: AUDIT.agendaCreated,
      entityType: ENTITY.agendaItem,
      entityId: n(row.id),
      entityLabel: row.title,
      after: snapshot(row),
    });
    await corrigendum(ctx, m, t, { added: n(row.id) });
    return row;
  });
  return views(item);
}

// ------------------------------------------------------------------ edit (8.3)
const TEXT_FIELDS = [
  'title',
  'description',
  'requiresResolution',
  'resolutionKind',
  'draftResolutionText',
] as const;
const OTHER_FIELDS = ['presenterUserId', 'durationMinutes', 'attachmentFileIds'] as const;
const MEETING_FIELDS = ['notes', 'outcome'] as const;
const sameValue = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export async function patchAgendaItem(
  ctx: Ctx,
  id: number,
  itemId: number,
  body: I<typeof s.agendaPatch>,
): Promise<AgendaItemView> {
  const item = await govTx(async t => {
    const m = await meetingOf(ctx, id, { t, lock: true });
    const row = await itemOf(m, itemId, t, body.version as number);
    const b = body as Record<string, unknown>;
    const changed = (f: string) =>
      b[f] !== undefined && !sameValue(f === 'requiresResolution' ? !!b[f] : b[f], row.get(f as never));
    const textChanged = TEXT_FIELDS.filter(changed);
    const otherChanged = OTHER_FIELDS.filter(changed);
    const meetingChanged = MEETING_FIELDS.filter(changed);
    if (!textChanged.length && !otherChanged.length && !meetingChanged.length) return row;
    if (textChanged.length || otherChanged.length) {
      assertStructural(m);
      if (textChanged.length) await assertAmendable(ctx, m);
    }
    if (meetingChanged.length) {
      if (m.status === 'DRAFT' || m.status === 'PUBLISHED' || m.status === 'CANCELLED')
        throw invalidState('Notes and outcomes are recorded once the meeting has started');
      if (m.minutesStatus === 'APPROVED')
        throw conflict(ERR.minutesLocked, 'The minutes are approved; the agenda is locked');
    }
    const patch: Record<string, unknown> = {};
    for (const f of [...textChanged, ...otherChanged, ...meetingChanged]) patch[f] = b[f] ?? null;
    for (const f of ['title', 'description', 'draftResolutionText', 'notes'] as const)
      if (typeof patch[f] === 'string') patch[f] = stripHtml(patch[f] as string);
    if ('requiresResolution' in patch) patch.requiresResolution = !!patch.requiresResolution;
    const requires = 'requiresResolution' in patch ? !!patch.requiresResolution : !!row.requiresResolution;
    const kind = 'resolutionKind' in patch ? patch.resolutionKind : row.resolutionKind;
    const text = 'draftResolutionText' in patch ? patch.draftResolutionText : row.draftResolutionText;
    if (requires && (!kind || !text))
      throw fieldError('resolutionKind', 'A resolution item needs the kind and a draft text');
    if (!requires && 'requiresResolution' in patch)
      Object.assign(patch, { resolutionKind: null, draftResolutionText: null });
    if ('presenterUserId' in patch)
      await assertMember(m.societyId, patch.presenterUserId as number | null, 'presenterUserId', t);
    if ('attachmentFileIds' in patch) {
      const next = (patch.attachmentFileIds as number[] | null) ?? [];
      const prev = (row.attachmentFileIds ?? []).map(Number);
      const removed = prev.filter(f => !next.includes(f));
      if (removed.length) await governancePorts().files.unlink('agenda_item', n(row.id), removed);
      await linkFiles(
        ctx,
        row,
        next.filter(f => !prev.includes(f)),
        t,
      );
      patch.attachmentFileIds = next.length ? next : null;
    }
    const before = snapshot(row);
    const structural = textChanged.length + otherChanged.length > 0;
    await row.update(
      {
        ...patch,
        ...(structural && m.status === 'PUBLISHED' ? { addedAfterPublish: true } : {}),
        version: n(row.version) + 1,
        updatedBy: userIdOf(ctx),
      } as never,
      { transaction: t },
    );
    await auditGov(ctx, t, {
      action: AUDIT.agendaUpdated,
      entityType: ENTITY.agendaItem,
      entityId: n(row.id),
      entityLabel: row.title,
      before,
      after: snapshot(row),
    });
    if (structural) await corrigendum(ctx, m, t, { changed: n(row.id) });
    return row;
  });
  return views(item);
}

// ------------------------------------------------------------------ delete (8.3; always allowed before the start, BR-22-7)
export async function deleteAgendaItem(ctx: Ctx, id: number, itemId: number, version: number): Promise<void> {
  await govTx(async t => {
    const m = await meetingOf(ctx, id, { t, lock: true });
    const row = await itemOf(m, itemId, t, version);
    assertStructural(m);
    const [poll] = await selectRows<{ id: number }>(
      `SELECT id FROM polls WHERE agendaItemId = :id AND deletedAt IS NULL AND status NOT IN ('CANCELLED') LIMIT 1`,
      { id: n(row.id) },
      t,
    );
    if (poll) throw invalidState('A poll is attached to this item; cancel the poll first');
    const before = snapshot(row);
    const seq = n(row.seq);
    await row.update({ version: n(row.version) + 1, updatedBy: userIdOf(ctx) } as never, { transaction: t });
    await row.destroy({ transaction: t });
    await shiftSeq(n(m.id), seq + 1, -1, t);
    if (row.attachmentFileIds?.length) await governancePorts().files.unlink('agenda_item', n(row.id));
    await auditGov(ctx, t, {
      action: AUDIT.agendaDeleted,
      entityType: ENTITY.agendaItem,
      entityId: n(row.id),
      entityLabel: row.title,
      before,
    });
    await corrigendum(ctx, m, t, { deleted: n(row.id) });
  });
}

// ------------------------------------------------------------------ reorder (BR-22-23)
export async function reorderAgenda(
  ctx: Ctx,
  id: number,
  body: I<typeof s.agendaReorder>,
): Promise<{ items: AgendaItemView[] }> {
  const meetingId = await govTx(async t => {
    const m = await meetingOf(ctx, id, { t, lock: true });
    assertStructural(m);
    const live = await liveAgenda(n(m.id), t, true);
    const ids = live.map(i => n(i.id));
    if (ids.length !== body.itemIds.length || !body.itemIds.every(i => ids.includes(i)))
      throw fieldError('itemIds', 'List every live agenda item of the meeting exactly once');
    const before = live.map(i => n(i.id));
    if (before.every((v, i) => v === body.itemIds[i])) return n(m.id);
    await execRows(
      `UPDATE agenda_items SET seq = seq + ${SHIFT} WHERE meetingId = :meetingId AND kind = 'AGENDA' AND deletedAt IS NULL`,
      { meetingId: n(m.id) },
      t,
    );
    for (let i = 0; i < body.itemIds.length; i++)
      await execRows(
        `UPDATE agenda_items SET seq = :seq, version = version + 1 WHERE id = :id`,
        { seq: i + 1, id: body.itemIds[i] },
        t,
      );
    await auditGov(ctx, t, {
      action: AUDIT.agendaReordered,
      entityType: ENTITY.meeting,
      entityId: n(m.id),
      entityLabel: m.meetingNo ?? m.title,
      before: { order: before },
      after: { order: body.itemIds },
    });
    await corrigendum(ctx, m, t, { reordered: true });
    return n(m.id);
  });
  return allViews(meetingId);
}

// ------------------------------------------------------------------ standard AGM agenda (BR-22-24)
export async function applyAgendaTemplate(ctx: Ctx, id: number): Promise<{ items: AgendaItemView[] }> {
  const meetingId = await govTx(async t => {
    const m = await meetingOf(ctx, id, { t, lock: true });
    if (m.meetingType !== 'AGM') throw invalidState('The standard agenda is for an AGM only');
    if (m.status !== 'DRAFT') throw invalidState('The standard agenda can be applied to a draft only');
    if ((await liveAgenda(n(m.id), t)).length) throw invalidState('The agenda is not empty');
    await insertStandardAgenda(ctx, m, t);
    await m.update(
      { agendaTemplate: 'AGM_STANDARD', version: n(m.version) + 1, updatedBy: userIdOf(ctx) } as never,
      { transaction: t },
    );
    const items = await liveAgenda(n(m.id), t);
    for (const i of items)
      await auditGov(ctx, t, {
        action: AUDIT.agendaCreated,
        entityType: ENTITY.agendaItem,
        entityId: n(i.id),
        entityLabel: i.title,
        after: snapshot(i),
      });
    return n(m.id);
  });
  return allViews(meetingId);
}
