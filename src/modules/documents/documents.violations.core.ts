import { Op, type Transaction } from 'sequelize';
import { ApprovalRequest, Resident, RuleViolation, SocietyRule, Unit } from '../../models';
import type { Ctx } from '../../types/context';
import { addDays, dueLabel } from './documents.calc';
import {
  APPROVAL_TYPE,
  COUNTED_VIOLATION_STATUSES,
  OPEN_VIOLATION_STATUSES,
  PERM,
  ROOM,
  RT,
  type EscalationStep,
} from './documents.constants';
import { documentsPorts } from './documents.ports';
import { emitAfterCommit, notFound, notifyAfterCommit, stale, tzOf } from './documents.shared';
import type { ResidentViolationView, ViolationView } from './documents.types';
import { peopleOf, personOf } from './documents.rulebook.service';

/**
 * Part 23.4 helpers of the violation workflow (BR-23-50..60): locks, offence number and fine (BR-23-55), views (README 3.4, resident views
 * ONLY through `residentViolationView`, BR-23-60), notifications to the flat and to staff (section 10) and the `unit:<id>` realtime event.
 */
export const violationNotFound = notFound('Violation');

/** BR-23-75: the unit row first (archived units too: a violation of a flat that left the books still moves on). */
export async function lockUnitRow(societyId: number, unitId: number, t: Transaction): Promise<void> {
  const u = await Unit.findOne({ where: { id: unitId, societyId }, transaction: t, lock: t.LOCK.UPDATE });
  if (!u) throw violationNotFound();
}
/** The violation's unit, then the violation `FOR UPDATE` (with `version` → `409 STALE_VERSION`). */
export async function lockViolation(
  societyId: number,
  id: number,
  t: Transaction,
  version?: number,
): Promise<RuleViolation> {
  const peek = await RuleViolation.findOne({
    where: { id, societyId },
    attributes: ['unitId'],
    transaction: t,
  });
  if (!peek) throw violationNotFound();
  await lockUnitRow(societyId, Number(peek.unitId), t);
  const row = await RuleViolation.findOne({
    where: { id, societyId },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (!row) throw violationNotFound();
  if (version !== undefined && Number(row.version) !== version) throw stale();
  return row;
}
export const bumpV = (row: RuleViolation, userId: number | null) => ({
  version: Number(row.version) + 1,
  updatedBy: userId,
});
export const isOpen = (status: string): boolean =>
  (OPEN_VIOLATION_STATUSES as readonly string[]).includes(status);

// ------------------------------------------------------------------ offence number and fine (BR-23-55)
/** `1 + count` of the unit's other WARNED / FINED / CLOSED violations of the key decided within the repeat window. */
export async function offenceNoOf(
  societyId: number,
  unitId: number,
  ruleKey: string,
  today: string,
  windowDays: number,
  excludeId: number | null,
  t?: Transaction,
): Promise<number> {
  const n = await RuleViolation.count({
    where: {
      societyId,
      unitId,
      ruleKey,
      status: [...COUNTED_VIOLATION_STATUSES],
      decidedOn: { [Op.gte]: addDays(today, -windowDays) },
      ...(excludeId ? { id: { [Op.ne]: excludeId } } : {}),
    },
    transaction: t,
  });
  return n + 1;
}
/** Multiplier of the entry with the largest `offenceNo ≤ offence` (100 when none). */
export function multiplierFor(escalation: EscalationStep[] | null | undefined, offenceNo: number): number {
  let m = 100;
  let best = 0;
  for (const e of escalation ?? [])
    if (e.offenceNo <= offenceNo && e.offenceNo > best) {
      best = e.offenceNo;
      m = e.multiplierPercent;
    }
  return m;
}
/** `roundHalfUp(default × multiplier / 100)` capped at `maxFinePaise`. */
export function suggestedFine(
  rule: Pick<SocietyRule, 'defaultFinePaise' | 'maxFinePaise' | 'escalation'>,
  offenceNo: number,
): { suggested: number; multiplierPercent: number } {
  const multiplierPercent = multiplierFor(rule.escalation, offenceNo);
  const raw = Math.floor((Number(rule.defaultFinePaise) * multiplierPercent + 50) / 100);
  return { suggested: Math.min(raw, Number(rule.maxFinePaise)), multiplierPercent };
}

// ------------------------------------------------------------------ views (README 3.4)
const iso = (d: Date | string | null | undefined): string | null => (d ? new Date(d).toISOString() : null);
const pct = (v: string | number | null | undefined): string => Number(v ?? 0).toFixed(2);
export interface ViolationLookups {
  units: Map<number, string>;
  residents: Map<number, string>;
  rules: Map<number, SocietyRule>;
  people: Map<number, string>;
  approvals: Map<number, { id: number; status: string }>;
  /** Open violations: the offence number a decision would get now and the fine it suggests (null: not fineable, or a warning). */
  suggested: Map<number, { offenceNo: number | null; finePaise: number | null }>;
}
/** Labels, names, rule versions, latest FINE_WAIVER approvals and suggested fines of a page of rows (a few queries, no N+1 on names). */
export async function lookups(
  rows: RuleViolation[],
  today: string,
  windowDays: number,
): Promise<ViolationLookups> {
  const ids = (f: (r: RuleViolation) => number | null | undefined) => [
    ...new Set(
      rows
        .map(f)
        .filter((x): x is number => !!x)
        .map(Number),
    ),
  ];
  const unitRows = ids(r => r.unitId).length
    ? await Unit.findAll({ where: { id: ids(r => r.unitId) }, attributes: ['id', 'label'] })
    : [];
  const resRows = ids(r => r.offenderResidentId).length
    ? await Resident.findAll({
        where: { id: ids(r => r.offenderResidentId) },
        attributes: ['id', 'name'],
        paranoid: false,
      })
    : [];
  const ruleRows = ids(r => r.ruleId).length
    ? await SocietyRule.findAll({ where: { id: ids(r => r.ruleId) } })
    : [];
  const approvalRows = rows.length
    ? await ApprovalRequest.findAll({
        where: {
          type: APPROVAL_TYPE.fineWaiver,
          entityId: rows.map(r => Number(r.id)),
          societyId: rows[0]!.societyId,
        },
        attributes: ['id', 'entityId', 'status'],
        order: [['id', 'ASC']],
      })
    : [];
  const approvals = new Map<number, { id: number; status: string }>();
  for (const a of approvalRows)
    approvals.set(Number(a.entityId), { id: Number(a.id), status: String(a.status) });
  const rules = new Map(ruleRows.map(r => [Number(r.id), r]));
  const suggested = new Map<number, { offenceNo: number | null; finePaise: number | null }>();
  const counts = new Map<string, number>();
  for (const r of rows) {
    const rule = rules.get(Number(r.ruleId));
    if (!isOpen(r.status) || !rule) {
      suggested.set(Number(r.id), { offenceNo: null, finePaise: null });
      continue;
    }
    const k = `${r.unitId}|${r.ruleKey}`;
    if (!counts.has(k))
      counts.set(
        k,
        await offenceNoOf(r.societyId, Number(r.unitId), r.ruleKey, today, windowDays, Number(r.id)),
      );
    const offenceNo = counts.get(k)!;
    // BR-23-55: a first offence of a `firstOffenceWarning` rule cannot be fined (the decision answers FIRST_OFFENCE_WARNING_ONLY)
    const warningOnly = offenceNo === 1 && !!rule.firstOffenceWarning;
    suggested.set(Number(r.id), {
      offenceNo,
      finePaise: rule.isFineable && !warningOnly ? suggestedFine(rule, offenceNo).suggested : null,
    });
  }
  return {
    units: new Map(unitRows.map(u => [Number(u.id), u.label])),
    residents: new Map(resRows.map(x => [Number(x.id), x.name])),
    rules,
    people: await peopleOf(rows.flatMap(r => [r.reportedByUserId, r.decidedBy])),
    approvals,
    suggested,
  };
}
async function evidenceOf(row: RuleViolation): Promise<NonNullable<ViolationView['evidence']>> {
  const ids = documentsPorts().files.list('rule_violation', Number(row.id));
  if (!ids.length) return [];
  const meta = await documentsPorts().files.meta(ids);
  return meta.map(m => ({ fileId: Number(m.id), name: m.name, contentType: m.contentType }));
}
/** Staff view; `list` rows leave out `noticeMessage, responseText, appealText, evidence`. */
export async function violationView(
  r: RuleViolation,
  l: ViolationLookups,
  o: { list?: boolean } = {},
): Promise<ViolationView> {
  const rule = l.rules.get(Number(r.ruleId));
  const fined = r.decision === 'FINE';
  const v: ViolationView = {
    id: Number(r.id),
    unitId: Number(r.unitId),
    unitLabel: l.units.get(Number(r.unitId)) ?? '',
    offenderResidentId: r.offenderResidentId ? Number(r.offenderResidentId) : null,
    offenderName: r.offenderResidentId ? (l.residents.get(Number(r.offenderResidentId)) ?? null) : null,
    rule: {
      id: Number(r.ruleId),
      ruleKey: r.ruleKey,
      versionNo: Number(r.ruleVersionNo),
      title: rule?.title ?? r.ruleKey,
      isFineable: !!rule?.isFineable,
      maxFinePaise: Number(rule?.maxFinePaise ?? 0),
    },
    source: r.source,
    refType: r.refType ?? null,
    refId: r.refId ? Number(r.refId) : null,
    status: r.status,
    occurredOn: r.occurredOn,
    description: r.description,
    location: r.location ?? null,
    reportedBy: personOf(l.people, r.reportedByUserId),
    reportedAt: iso(r.reportedAt)!,
    noticeIssuedAt: iso(r.noticeIssuedAt),
    responseDueOn: r.responseDueOn ?? null,
    respondedAt: iso(r.respondedAt),
    hearingAt: iso(r.hearingAt),
    hearingVenue: r.hearingVenue ?? null,
    offenceNo: r.offenceNo === null || r.offenceNo === undefined ? null : Number(r.offenceNo),
    suggestedOffenceNo: l.suggested.get(Number(r.id))?.offenceNo ?? null,
    suggestedFinePaise: l.suggested.get(Number(r.id))?.finePaise ?? null,
    isRepeatOffender: !!r.isRepeatOffender,
    decision: r.decision ?? null,
    decidedOn: r.decidedOn ?? null,
    decidedBy: personOf(l.people, r.decidedBy),
    decisionNote: r.decisionNote ?? null,
    baseFinePaise: fined ? Number(r.baseFinePaise) : null,
    multiplierPercent: fined ? Number(r.multiplierPercent) : null,
    finePaise: fined ? Number(r.finePaise) : null,
    waivedPaise: Number(r.waivedPaise ?? 0),
    waivedPercent: pct(r.waivedPercent),
    invoiceId: r.invoiceId ? Number(r.invoiceId) : null,
    invoiceNo: r.invoiceNo ?? null,
    fineDueOn: r.fineDueOn ?? null,
    appealUntil: r.appealUntil ?? null,
    appealFiledAt: iso(r.appealFiledAt),
    appealOutcome: r.appealOutcome ?? null,
    appealDecidedAt: iso(r.appealDecidedAt),
    approval: l.approvals.get(Number(r.id)) ?? null,
    closedAt: iso(r.closedAt),
    createdAt: iso(r.createdAt)!,
    version: Number(r.version),
  };
  if (!o.list) {
    v.noticeMessage = r.noticeMessage ?? null;
    v.responseText = r.responseText ?? null;
    v.appealText = r.appealText ?? null;
    v.evidence = await evidenceOf(r);
  }
  return v;
}
/**
 * The ONLY builder of resident views (README rule 12, BR-23-60): no reporter, decider, source reference, suggestion or approval; evidence
 * only after the notice; `canRespond` / `canAppeal` for the caller.
 */
export async function residentViolationView(
  ctx: Ctx,
  r: RuleViolation,
  l: ViolationLookups,
  today: string,
  o: { list?: boolean } = {},
): Promise<ResidentViolationView> {
  const {
    reportedBy: _reportedBy,
    decidedBy: _decidedBy,
    refType: _refType,
    refId: _refId,
    suggestedOffenceNo: _suggestedOffenceNo,
    suggestedFinePaise: _suggested,
    approval: _approval,
    ...rest
  } = await violationView(r, l, o);
  if (!o.list && !r.noticeIssuedAt) rest.evidence = [];
  const may = !!ctx.permissions?.has(PERM.residentCreate);
  return {
    ...rest,
    canRespond: may && ['NOTICE_SENT', 'HEARING_SCHEDULED'].includes(r.status) && !r.respondedAt,
    canAppeal: may && r.status === 'FINED' && !r.appealFiledAt && !!r.appealUntil && today <= r.appealUntil,
  };
}

// ------------------------------------------------------------------ notifications and realtime (section 10, 9.4; never the reporter)
export const rupeesText = (paise: number): string =>
  `₹${(paise / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
export function hearingText(ctx: Ctx, at: Date): string {
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: tzOf(ctx),
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(at);
}
export const dateText = (ymd: string): string => dueLabel(ymd).replace(/^Due /, '');
async function baseData(r: RuleViolation, t: Transaction): Promise<Record<string, unknown>> {
  const rule = await SocietyRule.findByPk(r.ruleId, { attributes: ['title'], transaction: t });
  const unit = await Unit.findByPk(r.unitId, { attributes: ['label'], transaction: t });
  return {
    violationId: Number(r.id),
    ruleTitle: (rule?.title ?? r.ruleKey).slice(0, 150),
    unitLabel: (unit?.label ?? `Unit ${r.unitId}`).slice(0, 30),
  };
}
/** The flat (every resident of the unit) and the `unit:<id>` event. */
export async function toFlat(
  t: Transaction,
  r: RuleViolation,
  templateKey: string | null,
  extra: Record<string, unknown> = {},
): Promise<void> {
  emitAfterCommit(t, ROOM.unit(Number(r.unitId)), RT.violationChanged, {
    violationId: Number(r.id),
    status: r.status,
  });
  if (!templateKey) return;
  notifyAfterCommit(
    t,
    templateKey,
    [{ unitId: Number(r.unitId) }],
    { ...(await baseData(r, t)), ...extra, link: `/me/violations/${r.id}` },
    { societyId: r.societyId },
  );
}
/** Staff holding a permission (or the Chairman and Secretary for the repeat-offender alert). */
export async function toStaff(
  t: Transaction,
  r: RuleViolation,
  templateKey: string,
  recipients: ({ permission: string } | { roleKey: string })[],
  extra: Record<string, unknown> = {},
  dedupeKey?: string,
): Promise<void> {
  notifyAfterCommit(
    t,
    templateKey,
    recipients,
    { ...(await baseData(r, t)), ...extra, link: `/rules/violations/${r.id}` },
    { societyId: r.societyId, ...(dedupeKey ? { dedupeKey } : {}) },
  );
}
