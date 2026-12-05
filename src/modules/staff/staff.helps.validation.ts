import { z } from 'zod';
import { GENDERS, HELP_STATUSES, HELP_TYPES, LIMITS, VERIFICATION_STATUSES } from './staff.constants';
import { nameOk, normaliseMobile } from './staff.rules';
import { HHMM, isYmd } from './staff.time';

/** Zod schemas of part 20.2 (8.9 – 8.14 admin). Bodies and queries are `.strict()`; ids in params match `^[1-9]\d{0,19}$`. */
const idRe = /^[1-9]\d{0,19}$/;
const pid = z.string().regex(idRe, 'Not a valid id').transform(Number);
export const idParam = z.object({ id: pid }).strict();
export const linkParam = z.object({ linkId: pid }).strict();
const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const qid = z.string().regex(idRe, 'Not a valid id').transform(Number);
export const version = z.number().int().positive();
export const ymd = z.string().refine(isYmd, 'Use YYYY-MM-DD');
const time = z.string().regex(HHMM, 'Use HH:mm');
const reason = z.string().trim().min(LIMITS.reasonMin).max(LIMITS.reasonMax);
const csvEnum = <T extends readonly [string, ...string[]]>(values: T) =>
  z
    .union([z.string(), z.array(z.string())])
    .transform(v =>
      (Array.isArray(v) ? v : [v])
        .flatMap(s => s.split(','))
        .map(s => s.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.enum(values)).min(1).max(values.length));

/** BR-20-2 name (trimmed). */
export const personName = z
  .string()
  .trim()
  .refine(nameOk, `Use ${LIMITS.nameMin} to ${LIMITS.nameMax} letters`);
/** BR-20-2 mobile: spaces, `+91` and a leading 0 stripped; 10 digits `^[6-9]\d{9}$`. */
export const mobile = z.string().transform((v, c) => {
  const m = normaliseMobile(v);
  if (!m) {
    c.addIssue({ code: 'custom', message: 'Enter a 10-digit mobile number' });
    return z.NEVER;
  }
  return m;
});
const optText = (min: number, max: number) => z.string().trim().min(min).max(max).nullable().optional();

/** 8.11 link fields (create). */
export const linkFields = {
  workDaysMask: z.number().int().min(1).max(127).optional(),
  slot1From: time,
  slot1To: time,
  slot2From: time.nullable().optional(),
  slot2To: time.nullable().optional(),
  notifyOnEntry: z.boolean().optional(),
  notifyOnExit: z.boolean().optional(),
  absenceAlert: z.boolean().optional(),
  absenceGraceMinutes: z.number().int().min(LIMITS.graceMin).max(LIMITS.graceMax).nullable().optional(),
};
export const linkCreate = z.object({ unitId: id, ...linkFields }).strict();
export const linkPatch = z
  .object({
    workDaysMask: linkFields.workDaysMask,
    slot1From: time.optional(),
    slot1To: time.optional(),
    slot2From: linkFields.slot2From,
    slot2To: linkFields.slot2To,
    notifyOnEntry: linkFields.notifyOnEntry,
    notifyOnExit: linkFields.notifyOnExit,
    absenceAlert: linkFields.absenceAlert,
    absenceGraceMinutes: linkFields.absenceGraceMinutes,
    version,
  })
  .strict();
export const linkEnd = z.object({ reason, version }).strict();

const helpFields = {
  name: personName,
  mobile: mobile.nullable().optional(),
  gender: z.enum(GENDERS).nullable().optional(),
  helpType: z.enum(HELP_TYPES),
  photoFileId: id.nullable().optional(),
  emergencyContactName: z
    .string()
    .trim()
    .refine(nameOk, `Use ${LIMITS.nameMin} to ${LIMITS.nameMax} letters`)
    .nullable()
    .optional(),
  emergencyContactMobile: mobile.nullable().optional(),
  address: optText(0, LIMITS.addressMax),
};
/** 8.10 POST (admin). */
export const helpCreate = z
  .object({
    ...helpFields,
    links: z
      .array(linkCreate)
      .max(LIMITS.linksPerCreate)
      .refine(ls => new Set(ls.map(l => l.unitId)).size === ls.length, 'Each flat may appear once')
      .optional(),
  })
  .strict();
/** 8.12 PATCH: 8.10 fields except `links`, plus `version`. */
export const helpPatch = z
  .object({
    name: helpFields.name.optional(),
    mobile: helpFields.mobile,
    gender: helpFields.gender,
    helpType: helpFields.helpType.optional(),
    photoFileId: helpFields.photoFileId,
    emergencyContactName: helpFields.emergencyContactName,
    emergencyContactMobile: helpFields.emergencyContactMobile,
    address: helpFields.address,
    version,
  })
  .strict();

export const versionOnly = z.object({ version }).strict();
export const withReason = z.object({ reason, version }).strict();
export const regenerate = z
  .object({ passcode: z.boolean(), qr: z.boolean(), version })
  .strict()
  .refine(b => b.passcode || b.qr, { message: 'Choose the passcode, the QR or both', path: ['passcode'] });
/** 8.13 admin absence. */
export const absenceCreate = z
  .object({
    fromDate: ymd,
    toDate: ymd,
    reason: z.string().trim().max(LIMITS.reasonMax).nullable().optional(),
  })
  .strict();

/** 8.9 list. */
export const helpList = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(LIMITS.pageMax).default(LIMITS.pageDefault),
    q: z.string().trim().min(2).max(60).optional(),
    status: csvEnum(HELP_STATUSES).optional(),
    helpType: csvEnum(HELP_TYPES).optional(),
    unitId: qid.optional(),
    verificationStatus: z.enum(VERIFICATION_STATUSES).optional(),
    sortBy: z.enum(['name', 'createdAt', 'ratingAvg']).default('name'),
    sortOrder: z.enum(['asc', 'desc']).optional(),
  })
  .strict();
export const detailQuery = z.object({ reveal: z.literal('contacts').optional() }).strict();
