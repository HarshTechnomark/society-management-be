import { Op, type Transaction } from 'sequelize';
import type { z } from 'zod';
import { now } from '../../lib/clock';
import { logger } from '../../lib/logger';
import { Document, DocumentFolder, DocumentVersion, RuleViolation, SocietyRule, User } from '../../models';
import type { Ctx } from '../../types/context';
import { assertMakerChecker } from '../access-control/access-control.policies';
import { notices } from '../communication/communication.public';
import { entitlements } from '../subscriptions/subscriptions.public';
import { addDays, percentText } from './documents.calc';
import {
  AUDIT,
  ENT,
  ENTITY,
  ERR,
  LIMITS,
  NOTICE,
  OPEN_VIOLATION_STATUSES,
  SEEDED_RULES,
  type RuleStatus,
} from './documents.constants';
import {
  auditDoc,
  conflict,
  diff,
  docTx,
  findRow,
  invalidState,
  lockRow,
  ruleNotFound,
  snapshot,
  societyCtx,
  societyIdOf,
  stale,
  todayOf,
  tzOf,
  unprocessable,
  userIdOf,
} from './documents.shared';
import type * as s from './documents.rulebook.validation';
import type { AckSummary, MyRuleBook, Page, Person, RuleSummary, RuleView } from './documents.types';

/**
 * Part 23.4 rule book service (BR-23-46..49, 6.6). One row per rule version; a key has at most one DRAFT and one PUBLISHED version
 * (`uq_rules_draft`, `uq_rules_published`). Seeded rules (7.15) are created once per society by `ensureRulesSeeded` on the first read or
 * write (and by `documents.ensureSeeded`). Response shapes: README 3.4.
 */
type I<T extends z.ZodTypeAny> = z.infer<T>;

// ------------------------------------------------------------------ seed (7.15, BR-23-74)
/**
 * Seeded rules of one society, once: PARKING (system, PUBLISHED) is the marker; it can never be deleted or retired, so a society that has
 * it was seeded (drafts the society deleted are not re-created). `ignoreDuplicates` keeps parallel first calls safe.
 */
export async function ensureRulesSeeded(societyId: number, t: Transaction | null = null): Promise<number> {
  const has = await SocietyRule.count({
    where: { societyId, ruleKey: 'PARKING' },
    transaction: t ?? undefined,
  });
  if (has) return 0;
  const today = todayOf(await societyCtx(societyId));
  const at = now();
  const rows = SEEDED_RULES.map(r => ({
    societyId,
    ruleKey: r.ruleKey,
    versionNo: 1,
    title: r.title,
    category: r.category,
    body: r.body,
    status: r.status,
    effectiveFrom: r.status === 'PUBLISHED' ? today : null,
    publishedAt: r.status === 'PUBLISHED' ? at : null,
    isFineable: r.isFineable,
    defaultFinePaise: r.defaultFinePaise,
    maxFinePaise: r.maxFinePaise,
    firstOffenceWarning: false,
    escalation: r.escalation,
    requiresAck: false,
    isSystem: r.isSystem,
    createdBy: null,
    updatedBy: null,
  }));
  await SocietyRule.bulkCreate(rows as never, { ignoreDuplicates: true, transaction: t ?? undefined });
  return rows.length;
}

// ------------------------------------------------------------------ views
const iso = (d: Date | string | null | undefined): string | null => (d ? new Date(d).toISOString() : null);
export async function peopleOf(ids: (number | null | undefined)[]): Promise<Map<number, string>> {
  const list = [...new Set(ids.filter((x): x is number => !!x).map(Number))];
  if (!list.length) return new Map();
  const rows = await User.findAll({ where: { id: list }, attributes: ['id', 'name'], paranoid: false });
  return new Map(rows.map(u => [Number(u.id), u.name ?? 'Former user']));
}
export const personOf = (people: Map<number, string>, id: number | null | undefined): Person | null =>
  id ? { id: Number(id), name: people.get(Number(id)) ?? 'Former user' } : null;

async function ruleView(row: SocietyRule): Promise<RuleView> {
  const versions = await SocietyRule.findAll({
    where: { societyId: row.societyId, ruleKey: row.ruleKey },
    order: [['versionNo', 'DESC']],
  });
  const people = await peopleOf([row.publishedBy, row.createdBy]);
  return {
    id: Number(row.id),
    ruleKey: row.ruleKey,
    versionNo: Number(row.versionNo),
    title: row.title,
    category: row.category,
    body: row.body,
    status: row.status,
    effectiveFrom: row.effectiveFrom ?? null,
    publishedAt: iso(row.publishedAt),
    publishedBy: personOf(people, row.publishedBy),
    retiredAt: iso(row.retiredAt),
    retireReason: row.retireReason ?? null,
    isFineable: !!row.isFineable,
    defaultFinePaise: Number(row.defaultFinePaise),
    maxFinePaise: Number(row.maxFinePaise),
    firstOffenceWarning: !!row.firstOffenceWarning,
    escalation: (row.escalation ?? []).map(e => ({
      offenceNo: Number(e.offenceNo),
      multiplierPercent: Number(e.multiplierPercent),
    })),
    requiresAck: !!row.requiresAck,
    ackNoticeId: row.ackNoticeId ? Number(row.ackNoticeId) : null,
    bylawRef: row.bylawRef ?? null,
    resolutionRef: row.resolutionRef ?? null,
    isSystem: !!row.isSystem,
    createdBy: personOf(people, row.createdBy),
    createdAt: iso(row.createdAt)!,
    updatedAt: iso(row.updatedAt)!,
    version: Number(row.version),
    history: versions.map(v => ({
      id: Number(v.id),
      versionNo: Number(v.versionNo),
      status: v.status,
      effectiveFrom: v.effectiveFrom ?? null,
      publishedAt: iso(v.publishedAt),
      retiredAt: iso(v.retiredAt),
    })),
  };
}

// ------------------------------------------------------------------ checks
interface FineFields {
  isFineable: boolean;
  defaultFinePaise: number;
  maxFinePaise: number;
  escalation: { offenceNo: number; multiplierPercent: number }[] | null;
}
/** BR-23-46 on the merged row (PATCH sends a part): fine only when fineable, default ≤ max, escalation offences distinct. */
function checkFine(r: FineFields): void {
  const def = Number(r.defaultFinePaise);
  const max = Number(r.maxFinePaise);
  if (!r.isFineable && (def > 0 || max > 0))
    throw unprocessable(ERR.validationFailed, 'Only a fineable rule can have a fine', 'defaultFinePaise');
  if (max < def)
    throw unprocessable(
      ERR.validationFailed,
      'The maximum fine must be at least the default',
      'maxFinePaise',
    );
  const offences = (r.escalation ?? []).map(e => e.offenceNo);
  if (new Set(offences).size !== offences.length)
    throw unprocessable(ERR.validationFailed, 'Offence numbers must be distinct', 'escalation');
}
const auditRule = (ctx: Ctx, t: Transaction, action: string, row: SocietyRule, extra: object = {}) =>
  auditDoc(ctx, t, {
    action,
    entityType: ENTITY.rule,
    entityId: Number(row.id),
    entityLabel: `${row.ruleKey} v${row.versionNo}`,
    ...extra,
  });
const bump = (row: SocietyRule, ctx: Ctx) => ({ version: Number(row.version) + 1, updatedBy: userIdOf(ctx) });

// ------------------------------------------------------------------ list
/** `GET /rules`: one row per key (filters match a key when any of its versions matches; `q` searches key and titles). */
export async function listRules(ctx: Ctx, q: I<typeof s.ruleList>): Promise<Page<RuleSummary>> {
  const societyId = societyIdOf(ctx);
  await ensureRulesSeeded(societyId);
  const rows = await SocietyRule.findAll({ where: { societyId }, order: [['versionNo', 'DESC']] });
  const byKey = new Map<string, SocietyRule[]>();
  for (const r of rows) byKey.set(r.ruleKey, [...(byKey.get(r.ruleKey) ?? []), r]);
  const open = await RuleViolation.findAll({
    where: { societyId, status: [...OPEN_VIOLATION_STATUSES] },
    attributes: ['ruleKey'],
  });
  const openOf = new Map<string, number>();
  for (const o of open) openOf.set(o.ruleKey, (openOf.get(o.ruleKey) ?? 0) + 1);
  const needle = q.q?.toLowerCase();
  const statuses = q.status as RuleStatus[] | undefined;
  const all: RuleSummary[] = [];
  for (const [ruleKey, versions] of byKey) {
    const latest = versions[0]!;
    const pub = versions.find(v => v.status === 'PUBLISHED');
    const draft = versions.find(v => v.status === 'DRAFT');
    const shown = pub ?? latest;
    if (q.ruleKey && ruleKey !== q.ruleKey) continue;
    if (q.category && shown.category !== q.category) continue;
    if (statuses && !versions.some(v => statuses.includes(v.status))) continue;
    if (
      needle &&
      !ruleKey.toLowerCase().includes(needle) &&
      !versions.some(v => v.title.toLowerCase().includes(needle))
    )
      continue;
    all.push({
      ruleKey,
      title: shown.title,
      category: shown.category,
      isSystem: versions.some(v => v.isSystem),
      latestVersionNo: Number(latest.versionNo),
      latestStatus: latest.status,
      published: pub
        ? {
            id: Number(pub.id),
            versionNo: Number(pub.versionNo),
            effectiveFrom: pub.effectiveFrom ?? '',
            version: Number(pub.version),
          }
        : null,
      draft: draft
        ? { id: Number(draft.id), versionNo: Number(draft.versionNo), version: Number(draft.version) }
        : null,
      openViolations: openOf.get(ruleKey) ?? 0,
    });
  }
  all.sort((a, b) => a.category.localeCompare(b.category) || a.ruleKey.localeCompare(b.ruleKey));
  const { page, limit } = q;
  return {
    data: all.slice((page - 1) * limit, page * limit),
    pagination: { page, limit, total: all.length, totalPages: Math.ceil(all.length / limit) },
  };
}

// ------------------------------------------------------------------ create, detail, edit, delete
/** `POST /rules`: a new key as DRAFT version 1 (an existing key → `409 RULE_KEY_EXISTS`; use new-version). */
export async function createRule(ctx: Ctx, input: I<typeof s.ruleCreate>): Promise<RuleView> {
  const societyId = societyIdOf(ctx);
  await ensureRulesSeeded(societyId);
  const fine: FineFields = {
    isFineable: input.isFineable,
    defaultFinePaise: input.defaultFinePaise ?? 0,
    maxFinePaise: input.maxFinePaise ?? input.defaultFinePaise ?? 0,
    escalation: input.escalation ?? null,
  };
  checkFine(fine);
  const row = await docTx(async t => {
    const exists = await SocietyRule.findOne({
      where: { societyId, ruleKey: input.ruleKey },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (exists)
      throw conflict(ERR.ruleKeyExists, 'A rule with this key exists. Create a new version of it instead.');
    const r = await SocietyRule.create(
      {
        societyId,
        ruleKey: input.ruleKey,
        versionNo: 1,
        title: input.title,
        category: input.category,
        body: input.body,
        status: 'DRAFT',
        ...fine,
        firstOffenceWarning: input.firstOffenceWarning,
        requiresAck: input.requiresAck,
        bylawRef: input.bylawRef ?? null,
        resolutionRef: input.resolutionRef ?? null,
        isSystem: false,
        createdBy: userIdOf(ctx),
        updatedBy: userIdOf(ctx),
      } as never,
      { transaction: t },
    );
    await auditRule(ctx, t, AUDIT.ruleCreated, r, {
      after: { ...snapshot(r), bodyLength: input.body.length },
    });
    return r;
  });
  return ruleView(row);
}

export async function ruleDetail(ctx: Ctx, id: number): Promise<RuleView> {
  return ruleView(await findRow(SocietyRule, societyIdOf(ctx), id, ruleNotFound));
}

/** `PATCH /rules/:id`: DRAFT only (`409 INVALID_STATE`). */
export async function patchRule(ctx: Ctx, id: number, input: I<typeof s.rulePatch>): Promise<RuleView> {
  const societyId = societyIdOf(ctx);
  const row = await docTx(async t => {
    const r = await lockRow(SocietyRule, societyId, id, t, ruleNotFound, { version: input.version });
    if (r.status !== 'DRAFT') throw invalidState('Only a draft can be edited. Create a new version.');
    const { version: _v, ...changes } = input;
    const next = Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined)) as Record<
      string,
      unknown
    >;
    if (next.isFineable === false) {
      if (next.defaultFinePaise === undefined) next.defaultFinePaise = 0;
      if (next.maxFinePaise === undefined) next.maxFinePaise = 0;
    }
    checkFine({
      isFineable: (next.isFineable as boolean | undefined) ?? !!r.isFineable,
      defaultFinePaise: Number(next.defaultFinePaise ?? r.defaultFinePaise),
      maxFinePaise: Number(next.maxFinePaise ?? r.maxFinePaise),
      escalation: (next.escalation as FineFields['escalation'] | undefined) ?? r.escalation ?? null,
    });
    const before = snapshot(r);
    await r.update({ ...next, ...bump(r, ctx) } as never, { transaction: t });
    const d = diff(before, snapshot(r));
    await auditRule(ctx, t, AUDIT.ruleUpdated, r, {
      before: d.before,
      after: { ...d.after, ...(typeof next.body === 'string' ? { bodyLength: next.body.length } : {}) },
    });
    return r;
  });
  return ruleView(row);
}

/**
 * `DELETE /rules/:id`: DRAFT only. A draft of a system rule may be deleted while its PUBLISHED version exists (BR-23-48 "always keep a
 * published version"); a system rule without a published version is protected (`409 RULE_SYSTEM_PROTECTED`).
 */
export async function deleteRule(ctx: Ctx, id: number, version: number): Promise<void> {
  const societyId = societyIdOf(ctx);
  await docTx(async t => {
    const r = await lockRow(SocietyRule, societyId, id, t, ruleNotFound, { version });
    if (r.isSystem) {
      const pub = await SocietyRule.count({
        where: { societyId, ruleKey: r.ruleKey, status: 'PUBLISHED' },
        transaction: t,
      });
      if (r.status !== 'DRAFT' || !pub)
        throw conflict(ERR.ruleSystemProtected, 'A system rule cannot be deleted');
    }
    if (r.status !== 'DRAFT') throw invalidState('Only a draft can be deleted');
    await auditRule(ctx, t, AUDIT.ruleDeleted, r, { before: snapshot(r) });
    await r.destroy({ transaction: t });
  });
}

/** `POST /rules/:id/new-version`: copies the LATEST version of the key into a draft (`409 RULE_DRAFT_EXISTS`). */
export async function newRuleVersion(ctx: Ctx, id: number): Promise<RuleView> {
  const societyId = societyIdOf(ctx);
  const row = await docTx(async t => {
    const anchor = await findRow(SocietyRule, societyId, id, ruleNotFound, t);
    const versions = await SocietyRule.findAll({
      where: { societyId, ruleKey: anchor.ruleKey },
      order: [['id', 'ASC']],
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    if (versions.some(v => v.status === 'DRAFT'))
      throw conflict(ERR.ruleDraftExists, 'This rule already has a draft');
    const latest = versions.reduce((a, b) => (Number(b.versionNo) > Number(a.versionNo) ? b : a));
    const r = await SocietyRule.create(
      {
        societyId,
        ruleKey: latest.ruleKey,
        versionNo: Number(latest.versionNo) + 1,
        title: latest.title,
        category: latest.category,
        body: latest.body,
        status: 'DRAFT',
        isFineable: latest.isFineable,
        defaultFinePaise: latest.defaultFinePaise,
        maxFinePaise: latest.maxFinePaise,
        firstOffenceWarning: latest.firstOffenceWarning,
        escalation: latest.escalation,
        requiresAck: latest.requiresAck,
        bylawRef: latest.bylawRef,
        resolutionRef: latest.resolutionRef,
        isSystem: latest.isSystem,
        createdBy: userIdOf(ctx),
        updatedBy: userIdOf(ctx),
      } as never,
      { transaction: t },
    );
    await auditRule(ctx, t, AUDIT.ruleCreated, r, {
      after: { ...snapshot(r), copiedFromVersionNo: Number(latest.versionNo) },
    });
    return r;
  });
  return ruleView(row);
}

// ------------------------------------------------------------------ publish, retire
/**
 * `POST /rules/:id/publish` (BR-23-47): maker-checker against the draft's author; `effectiveFrom` today … today + 90; the old PUBLISHED
 * version becomes SUPERSEDED in the same transaction. A rule with `requiresAck` gets its module 16 system notice AFTER the commit (module 16
 * writes in its own transaction, idempotent per rule id; a failure is logged and the rule stays published without `ackNoticeId`).
 */
export async function publishRule(ctx: Ctx, id: number, input: I<typeof s.rulePublish>): Promise<RuleView> {
  const societyId = societyIdOf(ctx);
  const today = todayOf(ctx);
  const effectiveFrom = input.effectiveFrom ?? today;
  if (effectiveFrom < today || effectiveFrom > addDays(today, LIMITS.publishAheadDays))
    throw unprocessable(
      ERR.validationFailed,
      `The rule can start from today up to ${LIMITS.publishAheadDays} days ahead`,
      'effectiveFrom',
    );
  const row = await docTx(async t => {
    const draft = await findRow(SocietyRule, societyId, id, ruleNotFound, t);
    const versions = await SocietyRule.findAll({
      where: { societyId, ruleKey: draft.ruleKey },
      order: [['id', 'ASC']],
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    const r = versions.find(v => Number(v.id) === id);
    if (!r) throw ruleNotFound();
    if (Number(r.version) !== input.version) throw stale();
    if (r.status !== 'DRAFT') throw invalidState('Only a draft can be published');
    if (r.createdBy) assertMakerChecker(ctx, Number(r.createdBy));
    const old = versions.find(v => v.status === 'PUBLISHED');
    if (old) {
      await old.update({ status: 'SUPERSEDED', ...bump(old, ctx) }, { transaction: t });
      await auditRule(ctx, t, AUDIT.ruleUpdated, old, {
        before: { status: 'PUBLISHED' },
        after: { status: 'SUPERSEDED', supersededById: Number(r.id) },
      });
    }
    await r.update(
      {
        status: 'PUBLISHED',
        effectiveFrom,
        publishedAt: now(),
        publishedBy: userIdOf(ctx),
        ...bump(r, ctx),
      },
      { transaction: t },
    );
    await auditRule(ctx, t, AUDIT.rulePublished, r, {
      before: { status: 'DRAFT' },
      after: { status: 'PUBLISHED', effectiveFrom, supersededId: old ? Number(old.id) : null },
    });
    return r;
  });
  if (row.requiresAck) await attachAckNotice(ctx, row);
  return ruleView(await findRow(SocietyRule, societyId, id, ruleNotFound));
}
/** Module 16 system notice for a published rule with acknowledgement (BR-23-47; module 16 is idempotent per rule id). */
async function attachAckNotice(ctx: Ctx, row: SocietyRule): Promise<void> {
  try {
    const res = await notices.createSystemNotice(ctx, {
      sourceModule: NOTICE.sourceModule,
      sourceRefType: NOTICE.sourceRefType,
      sourceRefId: Number(row.id),
      title: `New society rule: ${row.title}`.slice(0, 150),
      body: row.body,
      category: NOTICE.category,
      audience: { type: 'ALL' },
      requiresAck: true,
    });
    await SocietyRule.update({ ackNoticeId: res.noticeId }, { where: { id: row.id } });
  } catch (err) {
    logger.error({ err, ruleId: row.id }, 'rule acknowledgement notice failed');
  }
}

/** `POST /rules/:id/retire` (BR-23-48): PUBLISHED only; system rules are protected. Open violations keep their version. */
export async function retireRule(ctx: Ctx, id: number, reason: string): Promise<RuleView> {
  const societyId = societyIdOf(ctx);
  const row = await docTx(async t => {
    const r = await lockRow(SocietyRule, societyId, id, t, ruleNotFound);
    if (r.isSystem) throw conflict(ERR.ruleSystemProtected, 'A system rule cannot be retired');
    if (r.status !== 'PUBLISHED') throw invalidState('Only a published rule can be retired');
    await r.update(
      { status: 'RETIRED', retiredAt: now(), retireReason: reason, ...bump(r, ctx) },
      { transaction: t },
    );
    await auditRule(ctx, t, AUDIT.ruleRetired, r, {
      before: { status: 'PUBLISHED' },
      after: { status: 'RETIRED' },
      reason,
    });
    return r;
  });
  return ruleView(row);
}

// ------------------------------------------------------------------ acknowledgement (BR-23-49)
export async function ackSummary(ctx: Ctx, id: number): Promise<AckSummary> {
  const societyId = societyIdOf(ctx);
  const r = await findRow(SocietyRule, societyId, id, ruleNotFound);
  if (!r.ackNoticeId) return { noticeId: null, audience: 0, acknowledged: 0, percent: '0.00' };
  const sum = await notices.ackSummary(societyId, Number(r.ackNoticeId));
  return {
    noticeId: Number(r.ackNoticeId),
    audience: sum.audience,
    acknowledged: sum.acknowledged,
    percent: percentText(sum.acknowledged, sum.audience),
  };
}

/** `GET /me/rule-book`: published rules with the caller's acknowledgement; bye-laws only with `documents.bylaws_library`. */
export async function myRuleBook(ctx: Ctx): Promise<MyRuleBook> {
  const societyId = societyIdOf(ctx);
  await ensureRulesSeeded(societyId);
  const rows = await SocietyRule.findAll({
    where: { societyId, status: 'PUBLISHED' },
    order: [
      ['category', 'ASC'],
      ['title', 'ASC'],
    ],
  });
  const rules: MyRuleBook['rules'] = [];
  for (const r of rows) {
    const ack =
      r.ackNoticeId && ctx.user
        ? await notices.hasUserAcknowledged(societyId, Number(r.ackNoticeId), ctx.user.id)
        : null;
    rules.push({
      id: Number(r.id),
      ruleKey: r.ruleKey,
      versionNo: Number(r.versionNo),
      title: r.title,
      category: r.category,
      body: r.body,
      effectiveFrom: r.effectiveFrom ?? null,
      isFineable: !!r.isFineable,
      defaultFinePaise: Number(r.defaultFinePaise),
      requiresAck: !!r.requiresAck,
      noticeId: r.ackNoticeId ? Number(r.ackNoticeId) : null,
      acknowledgedAt: ack?.at ?? null,
    });
  }
  return { rules, bylaws: await bylawsOf(ctx, societyId) };
}
async function bylawsOf(ctx: Ctx, societyId: number): Promise<MyRuleBook['bylaws']> {
  if (!(await entitlements.isFeatureOn(societyId, ENT.bylawsLibrary as never))) return null;
  const folder = await DocumentFolder.findOne({ where: { societyId, systemKey: 'BYLAWS' } });
  if (!folder) return null;
  const docs = await Document.findAll({
    where: { societyId, folderId: folder.id, status: 'ACTIVE', currentVersionId: { [Op.ne]: null } },
    order: [['title', 'ASC']],
  });
  const versions = docs.length
    ? await DocumentVersion.findAll({
        where: { id: docs.map(d => Number(d.currentVersionId)) },
        attributes: ['id', 'createdAt'],
      })
    : [];
  const at = new Map(versions.map(v => [Number(v.id), v.createdAt]));
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tzOf(ctx) });
  return {
    folderId: Number(folder.id),
    documents: docs.map(d => {
      const created = at.get(Number(d.currentVersionId));
      return { id: Number(d.id), title: d.title, versionDate: created ? fmt.format(new Date(created)) : '' };
    }),
  };
}
