import { Op, type Transaction, type WhereOptions } from 'sequelize';
import type { z } from 'zod';
import { now } from '../../lib/clock';
import { RuleViolation, SocietyRule, Unit, UnitResident } from '../../models';
import type { Ctx } from '../../types/context';
import { ValidationError } from '../../utils/errors';
import { assertMakerChecker } from '../access-control/access-control.policies';
import { lockOpenForEntity, request as approvalRequest } from '../approvals/approvals.public';
import { invoices } from '../billing/billing.public';
import { units } from '../society-setup/society-setup.public';
import { startOfLocalDay } from '../vendors/vendors.time';
import { addDays } from './documents.calc';
import {
  APPROVAL_TYPE,
  AUDIT,
  CHARGE_HEAD,
  ENTITY,
  ERR,
  FILE_PURPOSE,
  LIMITS,
  NOTIFY,
  PERM,
  ROOM,
  RT,
} from './documents.constants';
import { documentsPorts } from './documents.ports';
import {
  auditDoc,
  conflict,
  diff,
  docTx,
  documentsSettings,
  emitAfterCommit,
  invalidState,
  lengthOf,
  ruleNotFound,
  snapshot,
  societyIdOf,
  todayOf,
  tzOf,
  unprocessable,
  userIdOf,
  fileGone,
} from './documents.shared';
import { ensureRulesSeeded } from './documents.rulebook.service';
import type * as s from './documents.rulebook.validation';
import type { DownloadUrl, Page, ResidentViolationView, ViolationView } from './documents.types';
import {
  bumpV,
  dateText,
  hearingText,
  isOpen,
  lockUnitRow,
  lockViolation,
  lookups,
  offenceNoOf,
  residentViolationView,
  rupeesText,
  suggestedFine,
  toFlat,
  toStaff,
  violationNotFound,
  violationView,
} from './documents.violations.core';

/**
 * Part 23.4 violations service (BR-23-50..60, 6.7). Every write runs in `docTx`, locks the unit row then the violation (BR-23-75), audits in
 * the same transaction (ids and lengths only, 9.3) and notifies / emits after commit. Resident views only through `residentViolationView()`
 * (README rule 12). Response shapes: README 3.4.
 */
type I<T extends z.ZodTypeAny> = z.infer<T>;

const vf = (field: string, message: string) => unprocessable(ERR.validationFailed, message, field);
const auditV = (ctx: Ctx, t: Transaction, action: string, row: RuleViolation, extra: object = {}) =>
  auditDoc(ctx, t, { action, entityType: ENTITY.violation, entityId: Number(row.id), ...extra });
async function view(ctx: Ctx, row: RuleViolation, list = false): Promise<ViolationView> {
  const set = await documentsSettings(row.societyId);
  return violationView(row, await lookups([row], todayOf(ctx), set.repeatWindowDays), { list });
}
async function reload(ctx: Ctx, id: number): Promise<ViolationView> {
  const row = await RuleViolation.findOne({ where: { id, societyId: societyIdOf(ctx) } });
  if (!row) throw violationNotFound();
  return view(ctx, row);
}
/** The PUBLISHED version of a key (`404 RULE_NOT_FOUND`). */
async function publishedRule(societyId: number, ruleKey: string, t: Transaction): Promise<SocietyRule> {
  const r = await SocietyRule.findOne({ where: { societyId, ruleKey, status: 'PUBLISHED' }, transaction: t });
  if (!r) throw ruleNotFound();
  return r;
}
/** An active resident link of the unit today. */
async function assertResidentOfUnit(
  societyId: number,
  unitId: number,
  residentId: number,
  today: string,
  t: Transaction,
): Promise<void> {
  const link = await UnitResident.findOne({
    where: {
      societyId,
      unitId,
      residentId,
      fromDate: { [Op.lte]: today },
      [Op.or]: [{ toDate: null }, { toDate: { [Op.gte]: today } }],
    } as never,
    transaction: t,
  });
  if (!link) throw vf('offenderResidentId', 'This person is not a resident of the flat');
}
function checkOccurredOn(occurredOn: string, today: string): void {
  if (occurredOn > today || occurredOn < addDays(today, -LIMITS.violationLookbackDays))
    throw vf('occurredOn', `The date must be within the last ${LIMITS.violationLookbackDays} days`);
}

// ------------------------------------------------------------------ list, detail
export async function listViolations(ctx: Ctx, q: I<typeof s.violationList>): Promise<Page<ViolationView>> {
  const societyId = societyIdOf(ctx);
  const tz = tzOf(ctx);
  const where: Record<string | symbol, unknown> = { societyId };
  if (q.status) where.status = q.status;
  if (q.unitId) where.unitId = q.unitId;
  if (q.ruleKey) where.ruleKey = q.ruleKey;
  if (q.isRepeatOffender !== undefined) where.isRepeatOffender = q.isRepeatOffender;
  if (q.from || q.to) {
    const range: Record<symbol, Date> = {};
    if (q.from) range[Op.gte] = startOfLocalDay(q.from, tz);
    if (q.to) range[Op.lt] = startOfLocalDay(addDays(q.to, 1), tz);
    where.reportedAt = range;
  }
  const sortBy = q.sortBy ?? 'reportedAt';
  const dir = (q.sortOrder ?? (sortBy === 'status' ? 'asc' : 'desc')).toUpperCase();
  const { rows, count } = await RuleViolation.findAndCountAll({
    where: where as WhereOptions,
    order: [
      [sortBy, dir],
      ['id', 'DESC'],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  const set = await documentsSettings(societyId);
  const l = await lookups(rows, todayOf(ctx), set.repeatWindowDays);
  const data: ViolationView[] = [];
  for (const r of rows) data.push(await violationView(r, l, { list: true }));
  return {
    data,
    pagination: { page: q.page, limit: q.limit, total: count, totalPages: Math.ceil(count / q.limit) },
  };
}
export const violationDetail = (ctx: Ctx, id: number): Promise<ViolationView> => reload(ctx, id);

// ------------------------------------------------------------------ create, edit (BR-23-50)
export async function createViolation(ctx: Ctx, input: I<typeof s.violationCreate>): Promise<ViolationView> {
  const societyId = societyIdOf(ctx);
  const today = todayOf(ctx);
  checkOccurredOn(input.occurredOn, today);
  await ensureRulesSeeded(societyId);
  const id = await docTx(async t => {
    await units.lockActive(societyId, input.unitId, t);
    const rule = await publishedRule(societyId, input.ruleKey, t);
    if (input.offenderResidentId)
      await assertResidentOfUnit(societyId, input.unitId, input.offenderResidentId, today, t);
    const row = await RuleViolation.create(
      {
        societyId,
        unitId: input.unitId,
        offenderResidentId: input.offenderResidentId ?? null,
        ruleId: Number(rule.id),
        ruleKey: rule.ruleKey,
        ruleVersionNo: Number(rule.versionNo),
        source: 'ADMIN',
        status: 'REPORTED',
        occurredOn: input.occurredOn,
        description: input.description,
        location: input.location ?? null,
        reportedByUserId: userIdOf(ctx),
        reportedAt: now(),
        createdBy: userIdOf(ctx),
        updatedBy: userIdOf(ctx),
      } as never,
      { transaction: t },
    );
    const files = input.evidenceFileIds ?? [];
    if (files.length)
      await documentsPorts().files.link(
        ctx,
        files,
        FILE_PURPOSE.ruleEvidence,
        'rule_violation',
        Number(row.id),
        t,
        {
          field: 'evidenceFileIds',
        },
      );
    await auditV(ctx, t, AUDIT.violationCreated, row, {
      entityLabel: rule.ruleKey,
      after: {
        ...snapshot(row),
        descriptionLength: lengthOf(input.description),
        evidenceCount: files.length,
      },
    });
    return Number(row.id);
  });
  return reload(ctx, id);
}

/** `PATCH /rule-violations/:id`: REPORTED only; evidence is replaced by the sent list. */
export async function patchViolation(
  ctx: Ctx,
  id: number,
  input: I<typeof s.violationPatch>,
): Promise<ViolationView> {
  const societyId = societyIdOf(ctx);
  const today = todayOf(ctx);
  const unlinks: number[] = [];
  await docTx(async t => {
    const row = await lockViolation(societyId, id, t, input.version);
    if (row.status !== 'REPORTED') throw invalidState('A violation can be edited only before the notice');
    if (input.occurredOn) checkOccurredOn(input.occurredOn, today);
    if (input.offenderResidentId)
      await assertResidentOfUnit(societyId, Number(row.unitId), input.offenderResidentId, today, t);
    const before = snapshot(row);
    const next: Record<string, unknown> = {};
    if (input.occurredOn !== undefined) next.occurredOn = input.occurredOn;
    if (input.description !== undefined) next.description = input.description;
    if (input.location !== undefined) next.location = input.location;
    if (input.offenderResidentId !== undefined) next.offenderResidentId = input.offenderResidentId;
    let evidence: { added: number; removed: number } | null = null;
    if (input.evidenceFileIds) {
      const current = documentsPorts().files.list('rule_violation', id);
      const add = input.evidenceFileIds.filter(f => !current.includes(f));
      unlinks.push(...current.filter(f => !input.evidenceFileIds!.includes(f)));
      if (add.length)
        await documentsPorts().files.link(ctx, add, FILE_PURPOSE.ruleEvidence, 'rule_violation', id, t, {
          field: 'evidenceFileIds',
        });
      evidence = { added: add.length, removed: unlinks.length };
    }
    await row.update({ ...next, ...bumpV(row, userIdOf(ctx)) } as never, { transaction: t });
    const d = diff(before, snapshot(row));
    await auditV(ctx, t, AUDIT.violationUpdated, row, {
      before: d.before,
      after: {
        ...d.after,
        ...(input.description !== undefined ? { descriptionLength: lengthOf(input.description) } : {}),
        ...(evidence ? { evidenceAdded: evidence.added, evidenceRemoved: evidence.removed } : {}),
      },
    });
  });
  if (unlinks.length) await documentsPorts().files.unlink('rule_violation', id, unlinks);
  return reload(ctx, id);
}

// ------------------------------------------------------------------ notice, response, hearing (BR-23-52, 53)
export async function sendNotice(
  ctx: Ctx,
  id: number,
  input: I<typeof s.noticeBody>,
): Promise<ViolationView> {
  const societyId = societyIdOf(ctx);
  const today = todayOf(ctx);
  const set = await documentsSettings(societyId);
  const due = input.responseDueOn ?? addDays(today, set.noticeResponseDays);
  if (due < addDays(today, 1) || due > addDays(today, LIMITS.noticeResponseMaxDays))
    throw vf('responseDueOn', `The reply date must be 1 to ${LIMITS.noticeResponseMaxDays} days ahead`);
  await docTx(async t => {
    const row = await lockViolation(societyId, id, t);
    if (row.status !== 'REPORTED') throw invalidState('A notice can be sent only for a reported violation');
    await row.update(
      {
        status: 'NOTICE_SENT',
        noticeIssuedAt: now(),
        noticeMessage: input.message,
        responseDueOn: due,
        ...bumpV(row, userIdOf(ctx)),
      },
      { transaction: t },
    );
    await auditV(ctx, t, AUDIT.violationNoticed, row, {
      before: { status: 'REPORTED' },
      after: { status: 'NOTICE_SENT', responseDueOn: due, messageLength: lengthOf(input.message) },
    });
    await toFlat(t, row, NOTIFY.showCauseNotice, { responseDueOn: dateText(due) });
  });
  return reload(ctx, id);
}

/** Once, while NOTICE_SENT or HEARING_SCHEDULED (`409 INVALID_STATE` otherwise or when already answered). */
async function respond(ctx: Ctx, id: number, text: string, unitIds: number[] | null): Promise<void> {
  const societyId = societyIdOf(ctx);
  await docTx(async t => {
    const row = await lockViolation(societyId, id, t);
    if (unitIds && !unitIds.includes(Number(row.unitId))) throw violationNotFound();
    if (!['NOTICE_SENT', 'HEARING_SCHEDULED'].includes(row.status) || row.respondedAt)
      throw invalidState('A response can be given once, after the notice and before the decision');
    await row.update(
      { responseText: text, respondedAt: now(), ...bumpV(row, userIdOf(ctx)) },
      { transaction: t },
    );
    await auditV(ctx, t, AUDIT.violationResponded, row, {
      after: { responseLength: lengthOf(text), byResident: !!unitIds },
    });
    await toStaff(t, row, NOTIFY.responseReceived, [{ permission: PERM.rulesEdit }]);
  });
}
export async function recordResponse(ctx: Ctx, id: number, text: string): Promise<ViolationView> {
  await respond(ctx, id, text, null);
  return reload(ctx, id);
}

export async function scheduleHearing(
  ctx: Ctx,
  id: number,
  input: I<typeof s.hearingBody>,
): Promise<ViolationView> {
  const societyId = societyIdOf(ctx);
  const at: Date = input.hearingAt;
  const nowMs = now().getTime();
  if (at.getTime() <= nowMs || at.getTime() > nowMs + LIMITS.hearingMaxDays * 86_400_000)
    throw unprocessable(
      ERR.hearingDateInvalid,
      `The hearing must be in the future and at most ${LIMITS.hearingMaxDays} days ahead`,
      'hearingAt',
    );
  await docTx(async t => {
    const row = await lockViolation(societyId, id, t);
    if (!['NOTICE_SENT', 'HEARING_SCHEDULED'].includes(row.status))
      throw invalidState('A hearing can be set only after the notice');
    const before = { status: row.status, hearingAt: row.hearingAt };
    await row.update(
      {
        status: 'HEARING_SCHEDULED',
        hearingAt: at,
        hearingVenue: input.hearingVenue ?? null,
        ...bumpV(row, userIdOf(ctx)),
      },
      { transaction: t },
    );
    await auditV(ctx, t, AUDIT.violationHearingScheduled, row, {
      before,
      after: { status: 'HEARING_SCHEDULED', hearingAt: at, hearingVenue: row.hearingVenue },
    });
    await toFlat(t, row, NOTIFY.hearingScheduled, { hearingAt: hearingText(ctx, at) });
  });
  return reload(ctx, id);
}

// ------------------------------------------------------------------ decision (BR-23-54..56)
async function alertRepeat(t: Transaction, row: RuleViolation, offenceNo: number): Promise<void> {
  await toStaff(t, row, NOTIFY.repeatOffenderAlert, [{ roleKey: 'chairman' }, { roleKey: 'secretary' }], {
    offenceNo,
  });
}
export async function decide(ctx: Ctx, id: number, input: I<typeof s.decisionBody>): Promise<ViolationView> {
  const societyId = societyIdOf(ctx);
  const today = todayOf(ctx);
  const set = await documentsSettings(societyId);
  const actor = userIdOf(ctx);
  const note = input.decisionNote ?? null;
  await docTx(async t => {
    const row = await lockViolation(societyId, id, t, input.version);
    if (row.reportedByUserId) assertMakerChecker(ctx, Number(row.reportedByUserId));
    if (!isOpen(row.status)) throw invalidState('This violation is already decided');
    const before = { status: row.status };
    if (input.decision === 'DISMISS') {
      if (!note || note.length < 5) throw vf('decisionNote', 'Give a reason of 5 to 500 characters');
      await row.update(
        {
          status: 'DISMISSED',
          decision: 'DISMISS',
          decidedOn: today,
          decidedBy: actor,
          decisionNote: note,
          ...bumpV(row, actor),
        },
        { transaction: t },
      );
      await auditV(ctx, t, AUDIT.violationDismissed, row, {
        before,
        after: { status: 'DISMISSED' },
        reason: note,
      });
      await toFlat(t, row, null);
      return;
    }
    const rule = await SocietyRule.findOne({ where: { id: row.ruleId, societyId }, transaction: t });
    if (!rule) throw ruleNotFound();
    const offenceNo = await offenceNoOf(
      societyId,
      Number(row.unitId),
      row.ruleKey,
      today,
      set.repeatWindowDays,
      id,
      t,
    );
    const repeat = offenceNo >= set.escalateAtOffence;
    if (input.decision === 'WARN') {
      await row.update(
        {
          status: 'WARNED',
          decision: 'WARN',
          decidedOn: today,
          decidedBy: actor,
          decisionNote: note,
          offenceNo,
          isRepeatOffender: repeat,
          ...bumpV(row, actor),
        },
        { transaction: t },
      );
      await auditV(ctx, t, AUDIT.violationWarned, row, {
        before,
        after: { status: 'WARNED', offenceNo, isRepeatOffender: repeat },
      });
      await toFlat(t, row, NOTIFY.warningIssued);
      if (repeat) await alertRepeat(t, row, offenceNo);
      return;
    }
    // FINE
    if (!rule.isFineable) throw unprocessable(ERR.ruleNotFineable, 'This rule does not carry a fine');
    if (set.requireNoticeBeforeFine) {
      if (row.status === 'REPORTED')
        throw unprocessable(ERR.noticeRequired, 'Send a show-cause notice before a fine');
      if (row.status === 'NOTICE_SENT' && !row.respondedAt && !(row.responseDueOn! < today))
        throw unprocessable(
          ERR.noticePeriodRunning,
          'Wait for the response or until the reply date has passed',
        );
      if (
        row.status === 'HEARING_SCHEDULED' &&
        row.hearingAt &&
        new Date(row.hearingAt).getTime() > now().getTime()
      )
        throw unprocessable(ERR.hearingNotHeld, 'The hearing has not been held yet');
    }
    if (offenceNo === 1 && rule.firstOffenceWarning)
      throw unprocessable(ERR.firstOffenceWarningOnly, 'A first offence of this rule gets a warning only');
    const { suggested, multiplierPercent } = suggestedFine(rule, offenceNo);
    const cap = Math.min(Number(rule.maxFinePaise), LIMITS.fineMaxPaise);
    const finePaise = input.finePaise ?? suggested;
    if (finePaise < LIMITS.fineMinPaise || finePaise > cap)
      throw unprocessable(
        ERR.fineAmountInvalid,
        `The fine must be between ${rupeesText(LIMITS.fineMinPaise)} and ${rupeesText(cap)}`,
        'finePaise',
        { maxAllowedPaise: cap },
      );
    if (finePaise !== suggested && (!note || note.length < 10))
      throw vf('decisionNote', 'Explain a fine different from the suggested one (at least 10 characters)');
    const fineDueOn = addDays(today, set.fineDueDays);
    const inv = await invoices.createAdHoc(
      ctx,
      {
        unitId: Number(row.unitId),
        chargeHeadKey: CHARGE_HEAD.fine,
        amountPaise: finePaise,
        refType: ENTITY.violation,
        refId: Number(row.id),
        dueDate: fineDueOn,
      },
      t,
    );
    await row.update(
      {
        status: 'FINED',
        decision: 'FINE',
        decidedOn: today,
        decidedBy: actor,
        decisionNote: note,
        offenceNo,
        isRepeatOffender: repeat,
        baseFinePaise: Number(rule.defaultFinePaise),
        multiplierPercent,
        finePaise,
        invoiceId: inv.invoiceId,
        invoiceNo: inv.invoiceNo,
        fineDueOn,
        appealUntil: addDays(today, set.appealDays),
        ...bumpV(row, actor),
      },
      { transaction: t },
    );
    await auditV(ctx, t, AUDIT.violationFined, row, {
      before,
      after: {
        status: 'FINED',
        offenceNo,
        finePaise,
        suggestedFinePaise: suggested,
        multiplierPercent,
        invoiceId: inv.invoiceId,
        isRepeatOffender: repeat,
      },
    });
    await toFlat(t, row, NOTIFY.fineLevied, { fineText: rupeesText(finePaise), invoiceNo: inv.invoiceNo });
    if (repeat) await alertRepeat(t, row, offenceNo);
  });
  return reload(ctx, id);
}

// ------------------------------------------------------------------ appeal (BR-23-57)
async function appeal(ctx: Ctx, id: number, text: string, unitIds: number[] | null): Promise<void> {
  const societyId = societyIdOf(ctx);
  const today = todayOf(ctx);
  await docTx(async t => {
    const row = await lockViolation(societyId, id, t);
    if (unitIds && !unitIds.includes(Number(row.unitId))) throw violationNotFound();
    if (row.appealFiledAt) throw conflict(ERR.appealAlreadyFiled, 'An appeal was already filed');
    if (row.status !== 'FINED') throw invalidState('Only a fine can be appealed');
    if (!row.appealUntil || today > row.appealUntil)
      throw unprocessable(ERR.appealWindowClosed, 'The appeal period is over');
    await row.update(
      { status: 'APPEAL_PENDING', appealFiledAt: now(), appealText: text, ...bumpV(row, userIdOf(ctx)) },
      { transaction: t },
    );
    await auditV(ctx, t, AUDIT.violationAppealed, row, {
      before: { status: 'FINED' },
      after: { status: 'APPEAL_PENDING', appealLength: lengthOf(text), byResident: !!unitIds },
    });
    await toFlat(t, row, null);
    await toStaff(t, row, NOTIFY.appealReceived, [{ permission: PERM.rulesApprove }]);
  });
}
export async function fileAppeal(ctx: Ctx, id: number, text: string): Promise<ViolationView> {
  await appeal(ctx, id, text, null);
  return reload(ctx, id);
}

/** Waiver percent as integer hundredths (`60.5` → 6050). */
const hundredths = (p: number | string): number => Math.round(Number(p) * 100);
/** Raises the FINE_WAIVER approval (BR-23-58) in `t`; the caller has locked the row and checked the state. */
async function raiseWaiver(
  ctx: Ctx,
  row: RuleViolation,
  percent: number,
  reason: string,
  source: 'WAIVE' | 'APPEAL',
  t: Transaction,
): Promise<void> {
  if (!row.invoiceId) throw invalidState('This fine has no invoice');
  if (hundredths(row.waivedPercent) + hundredths(percent) > 10_000)
    throw unprocessable(
      ERR.waiverExceedsFine,
      'The waivers would be more than the whole fine',
      'waivePercent',
    );
  if (await lockOpenForEntity(row.societyId, APPROVAL_TYPE.fineWaiver, Number(row.id), t))
    throw conflict(ERR.waiverPending, 'A waiver of this fine is already waiting for approval');
  const rule = await SocietyRule.findByPk(row.ruleId, { attributes: ['title'], transaction: t });
  const unit = await Unit.findByPk(row.unitId, { attributes: ['label'], transaction: t });
  await approvalRequest(
    ctx,
    {
      type: APPROVAL_TYPE.fineWaiver,
      entityType: ENTITY.violation,
      entityId: Number(row.id),
      title: `Fine waiver ${percent}% · ${rule?.title ?? row.ruleKey}${unit ? ` · ${unit.label}` : ''}`.slice(
        0,
        200,
      ),
      amountPaise: Math.round((Number(row.finePaise) * hundredths(percent)) / 10_000),
      payload: { violationId: Number(row.id), waivePercent: percent, reason, source },
      unitId: Number(row.unitId),
    },
    t,
  );
  emitAfterCommit(t, ROOM.societyAdmin(row.societyId), RT.approvalsChanged, {
    type: APPROVAL_TYPE.fineWaiver,
  });
}

export async function decideAppeal(
  ctx: Ctx,
  id: number,
  input: I<typeof s.appealDecisionBody>,
): Promise<ViolationView> {
  const societyId = societyIdOf(ctx);
  const actor = userIdOf(ctx);
  await docTx(async t => {
    const row = await lockViolation(societyId, id, t, input.version);
    if (row.decidedBy) assertMakerChecker(ctx, Number(row.decidedBy));
    if (row.status !== 'APPEAL_PENDING') throw invalidState('There is no appeal to decide');
    if (row.appealDecidedAt)
      throw conflict(ERR.waiverPending, 'The appeal was allowed and its waiver is waiting for approval');
    if (input.outcome === 'REJECT') {
      await row.update(
        {
          status: 'FINED',
          appealOutcome: 'REJECTED',
          appealDecidedBy: actor,
          appealDecidedAt: now(),
          ...bumpV(row, actor),
        },
        { transaction: t },
      );
      await auditV(ctx, t, AUDIT.violationAppealDecided, row, {
        before: { status: 'APPEAL_PENDING' },
        after: { status: 'FINED', appealOutcome: 'REJECTED' },
        reason: input.note ?? null,
      });
      await toFlat(t, row, NOTIFY.appealDecided, { outcome: 'REJECTED' });
      return;
    }
    const percent = input.waivePercent ?? 100;
    await row.update(
      { appealDecidedBy: actor, appealDecidedAt: now(), ...bumpV(row, actor) },
      { transaction: t },
    );
    await auditV(ctx, t, AUDIT.violationAppealDecided, row, {
      after: { status: 'APPEAL_PENDING', outcome: 'ALLOW', waivePercent: percent },
      reason: input.note ?? null,
    });
    await raiseWaiver(ctx, row, percent, input.note || 'Appeal allowed by the committee', 'APPEAL', t);
  });
  return reload(ctx, id);
}

/** `POST …/waive` (BR-23-58): a FINE_WAIVER approval on a FINED violation with an invoice. */
export async function requestWaiver(
  ctx: Ctx,
  id: number,
  input: I<typeof s.waiveBody>,
): Promise<ViolationView> {
  const societyId = societyIdOf(ctx);
  await docTx(async t => {
    const row = await lockViolation(societyId, id, t);
    if (row.status !== 'FINED' || !row.invoiceId) throw invalidState('Only an invoiced fine can be waived');
    await raiseWaiver(ctx, row, input.waivePercent, input.reason, 'WAIVE', t);
  });
  return reload(ctx, id);
}

// ------------------------------------------------------------------ evidence (BR-23-60, D6)
async function evidenceUrl(row: RuleViolation, fileId: number): Promise<DownloadUrl> {
  const linked = documentsPorts().files.list('rule_violation', Number(row.id));
  if (!linked.includes(fileId)) throw violationNotFound();
  const [meta] = await documentsPorts().files.meta([fileId]);
  const link = await documentsPorts().files.downloadUrl(fileId, { ttlMinutes: 5, disposition: 'attachment' });
  if (!meta) throw violationNotFound();
  if (!link) throw fileGone();
  return { url: link.url, expiresAt: link.expiresAt.toISOString(), fileName: meta.name };
}
export async function evidenceDownloadUrl(ctx: Ctx, id: number, fileId: number): Promise<DownloadUrl> {
  const row = await RuleViolation.findOne({ where: { id, societyId: societyIdOf(ctx) } });
  if (!row) throw violationNotFound();
  return evidenceUrl(row, fileId);
}

// ------------------------------------------------------------------ resident (`/me/violations`)
async function mine(ctx: Ctx, id: number): Promise<RuleViolation> {
  const row = await RuleViolation.findOne({ where: { id, societyId: societyIdOf(ctx) } });
  if (!row || !(ctx.unitIds ?? []).includes(Number(row.unitId))) throw violationNotFound();
  return row;
}
async function residentView(ctx: Ctx, row: RuleViolation, list = false): Promise<ResidentViolationView> {
  const set = await documentsSettings(row.societyId);
  const today = todayOf(ctx);
  return residentViolationView(ctx, row, await lookups([row], today, set.repeatWindowDays), today, { list });
}
export async function myViolations(
  ctx: Ctx,
  q: I<typeof s.myViolationList>,
): Promise<Page<ResidentViolationView>> {
  const societyId = societyIdOf(ctx);
  const mineUnits = ctx.unitIds ?? [];
  const unitIds = q.unitId ? mineUnits.filter(u => u === q.unitId) : mineUnits;
  if (!unitIds.length)
    return { data: [], pagination: { page: q.page, limit: q.limit, total: 0, totalPages: 0 } };
  const { rows, count } = await RuleViolation.findAndCountAll({
    where: { societyId, unitId: unitIds, ...(q.status ? { status: q.status } : {}) },
    order: [
      ['reportedAt', 'DESC'],
      ['id', 'DESC'],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  const set = await documentsSettings(societyId);
  const today = todayOf(ctx);
  const l = await lookups(rows, today, set.repeatWindowDays);
  const data: ResidentViolationView[] = [];
  for (const r of rows) data.push(await residentViolationView(ctx, r, l, today, { list: true }));
  return {
    data,
    pagination: { page: q.page, limit: q.limit, total: count, totalPages: Math.ceil(count / q.limit) },
  };
}
export async function myViolationDetail(ctx: Ctx, id: number): Promise<ResidentViolationView> {
  return residentView(ctx, await mine(ctx, id));
}
export async function respondMine(ctx: Ctx, id: number, text: string): Promise<ResidentViolationView> {
  await mine(ctx, id);
  await respond(ctx, id, text, ctx.unitIds ?? []);
  return residentView(ctx, await mine(ctx, id));
}
export async function appealMine(ctx: Ctx, id: number, text: string): Promise<ResidentViolationView> {
  await mine(ctx, id);
  await appeal(ctx, id, text, ctx.unitIds ?? []);
  return residentView(ctx, await mine(ctx, id));
}
/** Evidence for the offender flat only after the notice was sent (BR-23-60); otherwise the same 404. */
export async function myEvidenceDownloadUrl(ctx: Ctx, id: number, fileId: number): Promise<DownloadUrl> {
  const row = await mine(ctx, id);
  if (!row.noticeIssuedAt) throw violationNotFound();
  return evidenceUrl(row, fileId);
}

// ------------------------------------------------------------------ 8.11 `ruleViolations.create` (BR-23-51)
export interface SourceViolationInput {
  unitId: number;
  ruleKey: string;
  description: string;
  finePaise: number;
  refType: string;
  refId: number;
  occurredOn?: string;
  offenderResidentId?: number;
  location?: string;
  reportedByUserId?: number;
}
/**
 * A SYSTEM violation decided by the calling module (19 parking, 09 renovation), in the caller's transaction: idempotent per
 * `(societyId, refType, refId)`; no notice, hearing, maximum or multiplier; fine > 0 → invoice and FINED, 0 → WARNED. No plan check.
 */
export async function createFromSource(
  ctx: Ctx,
  input: SourceViolationInput,
  t: Transaction,
): Promise<{ id: number; invoiceId: number | null; invoiceNo: string | null }> {
  const societyId = societyIdOf(ctx);
  const today = todayOf(ctx);
  const errors: { field: string; message: string }[] = [];
  if (typeof input.refType !== 'string' || !/^[a-z_]{2,40}$/.test(input.refType))
    errors.push({ field: 'refType', message: 'Use lower-case letters and _ (2–40)' });
  if (!Number.isSafeInteger(input.refId) || input.refId < 1)
    errors.push({ field: 'refId', message: 'Must be a positive whole number' });
  const description = String(input.description ?? '').trim();
  if (description.length < 5 || description.length > LIMITS.descriptionMax)
    errors.push({ field: 'description', message: `Must be 5 to ${LIMITS.descriptionMax} characters` });
  if (input.occurredOn !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(input.occurredOn))
    errors.push({ field: 'occurredOn', message: 'Use YYYY-MM-DD' });
  if (errors.length) throw new ValidationError(errors);
  const fine = input.finePaise;
  if (
    !Number.isSafeInteger(fine) ||
    (fine !== 0 && (fine < LIMITS.fineMinPaise || fine > LIMITS.fineMaxPaise))
  )
    throw unprocessable(ERR.fineAmountInvalid, 'The fine must be 0 or between ₹1 and ₹10,000', 'finePaise');
  await lockUnitRow(societyId, input.unitId, t);
  const existing = await RuleViolation.findOne({
    where: { societyId, refType: input.refType, refId: input.refId },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  const out = (r: RuleViolation) => ({
    id: Number(r.id),
    invoiceId: r.invoiceId ? Number(r.invoiceId) : null,
    invoiceNo: r.invoiceNo ?? null,
  });
  if (existing) return out(existing);
  await ensureRulesSeeded(societyId, t);
  const rule = await publishedRule(societyId, input.ruleKey, t);
  const set = await documentsSettings(societyId);
  const offenceNo = await offenceNoOf(
    societyId,
    input.unitId,
    rule.ruleKey,
    today,
    set.repeatWindowDays,
    null,
    t,
  );
  const repeat = offenceNo >= set.escalateAtOffence;
  const actor = userIdOf(ctx);
  const row = await RuleViolation.create(
    {
      societyId,
      unitId: input.unitId,
      offenderResidentId: input.offenderResidentId ?? null,
      ruleId: Number(rule.id),
      ruleKey: rule.ruleKey,
      ruleVersionNo: Number(rule.versionNo),
      source: 'SYSTEM',
      refType: input.refType,
      refId: input.refId,
      status: fine > 0 ? 'FINED' : 'WARNED',
      occurredOn: input.occurredOn ?? today,
      description,
      location: input.location?.slice(0, 150) ?? null,
      reportedByUserId: input.reportedByUserId ?? null,
      reportedAt: now(),
      offenceNo,
      isRepeatOffender: repeat,
      decision: fine > 0 ? 'FINE' : 'WARN',
      decidedOn: today,
      decidedBy: actor,
      baseFinePaise: fine,
      multiplierPercent: 100,
      finePaise: fine,
      createdBy: actor,
      updatedBy: actor,
    } as never,
    { transaction: t },
  );
  if (fine > 0) {
    const fineDueOn = addDays(today, set.fineDueDays);
    const inv = await invoices.createAdHoc(
      ctx,
      {
        unitId: input.unitId,
        chargeHeadKey: CHARGE_HEAD.fine,
        amountPaise: fine,
        refType: ENTITY.violation,
        refId: Number(row.id),
        dueDate: fineDueOn,
      },
      t,
    );
    await row.update(
      {
        invoiceId: inv.invoiceId,
        invoiceNo: inv.invoiceNo,
        fineDueOn,
        appealUntil: addDays(today, set.appealDays),
      },
      { transaction: t },
    );
  }
  await auditV(ctx, t, fine > 0 ? AUDIT.violationFined : AUDIT.violationWarned, row, {
    entityLabel: rule.ruleKey,
    after: {
      ...snapshot(row),
      descriptionLength: description.length,
    },
  });
  await toFlat(
    t,
    row,
    fine > 0 ? NOTIFY.fineLevied : NOTIFY.warningIssued,
    fine > 0 ? { fineText: rupeesText(fine), invoiceNo: row.invoiceNo } : {},
  );
  if (repeat) await alertRepeat(t, row, offenceNo);
  return out(row);
}
