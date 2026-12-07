import { z } from 'zod';
import {
  COMPLIANCE_CATEGORIES,
  COMPLIANCE_ITEM_STATUSES,
  COMPLIANCE_ITEM_TYPES,
  LIMITS,
  OCCURRENCE_STATUSES,
  USER_RECURRENCES,
} from './documents.constants';
import { csvEnum, fileIds, id, optText, page, qid, sortBy, text, version, ymd } from './documents.validation';

/**
 * Part 23.5 schemas: compliance templates, items, occurrences, summary (8.10). `SOURCE` recurrence is set only by the ports. Template keys
 * are checked against `COMPLIANCE_TEMPLATES` in the service; owner eligibility (`422 OWNER_NOT_ELIGIBLE`) and completion date
 * (`422 COMPLETION_DATE_INVALID`) too.
 */
const recurrence = z.enum(USER_RECURRENCES as [string, ...string[]]);
const reminderDays = z
  .array(z.number().int().min(0).max(365))
  .min(1)
  .max(5)
  .refine(a => new Set(a).size === a.length, 'Reminder days must be distinct');
const itemFields = {
  templateKey: z.string().regex(/^[A-Z][A-Z0-9_]{1,49}$/, 'Not a valid template key'),
  title: text(3, 150),
  category: z.enum(COMPLIANCE_CATEGORIES),
  itemType: z.enum(COMPLIANCE_ITEM_TYPES),
  recurrence,
  anchorDate: ymd,
  relativeMonths: z.number().int().min(0).max(24),
  relativeDays: z.number().int().min(-60).max(60),
  leadDays: z.number().int().min(0).max(180),
  reminderDays,
  evidenceRequired: z.boolean(),
  ownerUserId: id.nullable(),
  backupUserId: id.nullable(),
  guidance: optText(500),
};
type Schedule = {
  recurrence?: string;
  anchorDate?: string | null;
  relativeMonths?: number | null;
  relativeDays?: number | null;
};
const scheduleRule = (v: Schedule) =>
  v.recurrence === 'FY_END_RELATIVE'
    ? v.relativeMonths !== undefined && v.relativeMonths !== null
    : v.recurrence === undefined || !!v.anchorDate;
const SCHEDULE = {
  message: 'Give an anchor date, or relative months for FY_END_RELATIVE',
  path: ['anchorDate'],
};
const ownersDiffer = (v: { ownerUserId?: number | null; backupUserId?: number | null }) =>
  !v.ownerUserId || !v.backupUserId || v.ownerUserId !== v.backupUserId;
const OWNERS = { message: 'The backup must differ from the owner', path: ['backupUserId'] };

/**
 * With `templateKey` the template fills every field the body leaves out (title, category, itemType, recurrence, relative months and days,
 * lead and reminder days, evidence, guidance) and the schedule is checked by the service (`422 RECURRENCE_INVALID`, 7.13). Without it
 * `title`, `category`, `itemType` and `recurrence` are required. Defaults (lead 30, reminders [30,7,1], evidence true) are applied by the
 * service after the template, so they are not zod defaults here.
 */
export const itemCreate = z
  .object({
    templateKey: itemFields.templateKey.optional(),
    title: itemFields.title.optional(),
    category: itemFields.category.optional(),
    itemType: itemFields.itemType.optional(),
    recurrence: itemFields.recurrence.optional(),
    anchorDate: itemFields.anchorDate.optional(),
    relativeMonths: itemFields.relativeMonths.optional(),
    relativeDays: itemFields.relativeDays.optional(),
    leadDays: itemFields.leadDays.optional(),
    reminderDays: itemFields.reminderDays.optional(),
    evidenceRequired: itemFields.evidenceRequired.optional(),
    ownerUserId: itemFields.ownerUserId.optional(),
    backupUserId: itemFields.backupUserId.optional(),
    guidance: itemFields.guidance,
  })
  .strict()
  .refine(v => !!v.templateKey || (!!v.title && !!v.category && !!v.itemType && !!v.recurrence), {
    message: 'Give title, category, itemType and recurrence, or a templateKey',
    path: ['title'],
  })
  .refine(v => !!v.templateKey || scheduleRule(v), SCHEDULE)
  .refine(ownersDiffer, OWNERS);
/** README rule 9: no defaults in PATCH. Changing the schedule regenerates UPCOMING occurrences (service). */
export const itemPatch = z
  .object({
    version,
    title: itemFields.title.optional(),
    category: itemFields.category.optional(),
    itemType: itemFields.itemType.optional(),
    recurrence: itemFields.recurrence.optional(),
    anchorDate: itemFields.anchorDate.nullable().optional(),
    relativeMonths: itemFields.relativeMonths.nullable().optional(),
    relativeDays: itemFields.relativeDays.nullable().optional(),
    leadDays: itemFields.leadDays.optional(),
    reminderDays: itemFields.reminderDays.optional(),
    evidenceRequired: itemFields.evidenceRequired.optional(),
    ownerUserId: itemFields.ownerUserId.optional(),
    backupUserId: itemFields.backupUserId.optional(),
    guidance: itemFields.guidance,
  })
  .strict()
  .refine(ownersDiffer, OWNERS);
export const itemState = z.object({ version, reason: optText(LIMITS.reasonMax) }).strict();
export const itemList = z
  .object({
    status: csvEnum(COMPLIANCE_ITEM_STATUSES).optional(),
    category: z.enum(COMPLIANCE_CATEGORIES).optional(),
    itemType: z.enum(COMPLIANCE_ITEM_TYPES).optional(),
    ownerUserId: qid.optional(),
    page: page.page,
    limit: page.limit,
  })
  .strict();
export const occurrenceList = z
  .object({
    status: csvEnum(OCCURRENCE_STATUSES).optional(),
    category: z.enum(COMPLIANCE_CATEGORIES).optional(),
    itemId: qid.optional(),
    from: ymd.optional(),
    to: ymd.optional(),
    ownerUserId: qid.optional(),
    ...page,
    sortBy: sortBy(['dueDate']),
  })
  .strict();
/** `evidenceFileIds` 0–5 here; "required when the item needs evidence" is `422 EVIDENCE_REQUIRED` from the service. */
export const occurrenceComplete = z
  .object({
    version,
    completedOn: ymd,
    evidenceFileIds: fileIds(0, LIMITS.evidenceFilesMax).optional(),
    certificateNo: optText(60),
    validUntil: ymd.optional(),
    note: optText(500),
  })
  .strict();
export const occurrenceNotApplicable = z.object({ version, reason: text(10, LIMITS.reasonMax) }).strict();
export type ItemCreate = z.infer<typeof itemCreate>;
export type ItemPatch = z.infer<typeof itemPatch>;
export type OccurrenceComplete = z.infer<typeof occurrenceComplete>;
