import { z } from 'zod';
import { LIMITS, RULE_CATEGORIES, RULE_STATUSES, VIOLATION_STATUSES } from './documents.constants';
import {
  bool,
  csvEnum,
  fileIds,
  id,
  instant,
  optText,
  page,
  percent2,
  q,
  qid,
  sortBy,
  text,
  version,
  ymd,
} from './documents.validation';

/**
 * Part 23.4 schemas: rule book and violations (8.8, 8.9). Fine amount against `maxFinePaise`, notice and hearing dates against today and
 * `occurredOn` within 90 days are checked in the service (422 codes of 8.9), never here.
 */
const escalation = z
  .array(
    z
      .object({
        offenceNo: z.number().int().min(2).max(LIMITS.escalationOffenceMax),
        multiplierPercent: z.number().int().min(100).max(1000),
      })
      .strict(),
  )
  .max(LIMITS.escalationOffenceMax - 1)
  .refine(
    a => a.every((s, i) => i === 0 || s.offenceNo > a[i - 1]!.offenceNo),
    'Offence numbers must ascend',
  );
const ruleFields = {
  title: text(3, 150),
  category: z.enum(RULE_CATEGORIES),
  body: text(LIMITS.ruleBodyMin, LIMITS.ruleBodyMax),
  isFineable: z.boolean(),
  defaultFinePaise: z.number().int().min(0).max(LIMITS.fineMaxPaise),
  maxFinePaise: z.number().int().min(0).max(LIMITS.fineMaxPaise),
  firstOffenceWarning: z.boolean(),
  escalation,
  requiresAck: z.boolean(),
  bylawRef: optText(100),
  resolutionRef: optText(100),
};
type FineFields = { isFineable?: boolean; defaultFinePaise?: number; maxFinePaise?: number };
const fineRule = (v: FineFields) =>
  (v.isFineable !== false || !v.defaultFinePaise) &&
  (v.maxFinePaise === undefined || v.defaultFinePaise === undefined || v.maxFinePaise >= v.defaultFinePaise);
const FINE = { message: 'Fine amounts do not fit the rule', path: ['defaultFinePaise'] };
export const ruleCreate = z
  .object({
    ruleKey: z.string().regex(/^[A-Z][A-Z0-9_]{1,39}$/, 'Use capitals, digits and _ (2–40)'),
    ...ruleFields,
    defaultFinePaise: ruleFields.defaultFinePaise.optional(),
    maxFinePaise: ruleFields.maxFinePaise.optional(),
    firstOffenceWarning: ruleFields.firstOffenceWarning.default(false),
    escalation: ruleFields.escalation.optional(),
    requiresAck: ruleFields.requiresAck.default(false),
  })
  .strict()
  .refine(fineRule, FINE);
/** README rule 9: no defaults in PATCH. */
export const rulePatch = z
  .object({
    version,
    title: ruleFields.title.optional(),
    category: ruleFields.category.optional(),
    body: ruleFields.body.optional(),
    isFineable: ruleFields.isFineable.optional(),
    defaultFinePaise: ruleFields.defaultFinePaise.optional(),
    maxFinePaise: ruleFields.maxFinePaise.optional(),
    firstOffenceWarning: ruleFields.firstOffenceWarning.optional(),
    escalation: ruleFields.escalation.optional(),
    requiresAck: ruleFields.requiresAck.optional(),
    bylawRef: ruleFields.bylawRef,
    resolutionRef: ruleFields.resolutionRef,
  })
  .strict()
  .refine(fineRule, FINE);
export const ruleDelete = z.object({ version }).strict();
export const rulePublish = z.object({ version, effectiveFrom: ymd.optional() }).strict();
export const ruleRetire = z.object({ reason: text(5, LIMITS.reasonMax) }).strict();
export const ruleList = z
  .object({
    status: csvEnum(RULE_STATUSES).optional(),
    category: z.enum(RULE_CATEGORIES).optional(),
    ruleKey: z.string().max(40).optional(),
    q: q.optional(),
    page: page.page,
    limit: page.limit,
  })
  .strict();

export const violationCreate = z
  .object({
    unitId: id,
    ruleKey: z.string().regex(/^[A-Z][A-Z0-9_]{1,39}$/, 'Not a valid rule key'),
    occurredOn: ymd,
    description: text(10, LIMITS.descriptionMax),
    location: optText(150),
    offenderResidentId: id.optional(),
    evidenceFileIds: fileIds(0, LIMITS.evidenceFilesMax).optional(),
  })
  .strict();
export const violationPatch = z
  .object({
    version,
    occurredOn: ymd.optional(),
    description: text(10, LIMITS.descriptionMax).optional(),
    location: optText(150),
    offenderResidentId: id.nullable().optional(),
    evidenceFileIds: fileIds(0, LIMITS.evidenceFilesMax).optional(),
  })
  .strict();
export const violationList = z
  .object({
    status: csvEnum(VIOLATION_STATUSES).optional(),
    unitId: qid.optional(),
    ruleKey: z.string().max(40).optional(),
    from: ymd.optional(),
    to: ymd.optional(),
    isRepeatOffender: bool.optional(),
    ...page,
    sortBy: sortBy(['reportedAt', 'occurredOn', 'status']),
  })
  .strict();
export const myViolationList = z
  .object({
    status: csvEnum(VIOLATION_STATUSES).optional(),
    unitId: qid.optional(),
    page: page.page,
    limit: page.limit,
  })
  .strict();
export const noticeBody = z.object({ message: text(10, 2000), responseDueOn: ymd.optional() }).strict();
export const responseBody = z.object({ text: text(5, 2000) }).strict();
export const hearingBody = z.object({ hearingAt: instant, hearingVenue: optText(150) }).strict();
export const decisionBody = z
  .object({
    version,
    decision: z.enum(['WARN', 'FINE', 'DISMISS']),
    finePaise: z.number().int().min(0).max(LIMITS.fineMaxPaise).optional(),
    decisionNote: optText(500),
  })
  .strict();
export const appealBody = z.object({ text: text(10, 2000) }).strict();
export const appealDecisionBody = z
  .object({
    version,
    outcome: z.enum(['REJECT', 'ALLOW']),
    waivePercent: percent2(0.01, 100).optional(),
    note: optText(500),
  })
  .strict();
export const waiveBody = z.object({ waivePercent: percent2(0.01, 100), reason: text(10, 500) }).strict();
export type RuleCreate = z.infer<typeof ruleCreate>;
export type ViolationCreate = z.infer<typeof violationCreate>;
export type DecisionBody = z.infer<typeof decisionBody>;
