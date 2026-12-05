import { z } from 'zod';
import {
  EMPLOYER_TYPES,
  EXIT_REASONS,
  GENDERS,
  LIMITS,
  LOGIN_ROLE_KEYS,
  STAFF_CATEGORIES,
  STAFF_STATUSES,
  VERIFICATION_STATUSES,
} from './staff.constants';
import { employeeCodeOk, nameOk, normaliseMobile } from './staff.rules';

/** Zod schemas of part 20.1 society staff (8.2 – 8.8). Bodies and queries are `.strict()`; ids in params match `^[1-9]\d{0,19}$`. */
const idRe = /^[1-9]\d{0,19}$/;
export const idParam = z.object({ id: z.string().regex(idRe, 'Not a valid id').transform(Number) }).strict();
export const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const qid = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const ymd = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .refine(v => {
    const d = new Date(`${v}T00:00:00.000Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
  }, 'Not a real date');
const hhmmRe = /^([01]\d|2[0-3]):[0-5]\d$/;
const time = z.string().regex(hhmmRe, 'Use HH:mm');
export const version = z.number().int().positive();
export const reason = z.string().trim().min(LIMITS.reasonMin).max(LIMITS.reasonMax);
const text = (min: number, max: number) => z.string().trim().min(min).max(max);
/** `status=A,B` or repeated `status` → array of enum values. */
export const csvEnum = <T extends readonly [string, ...string[]]>(values: T) =>
  z
    .union([z.string(), z.array(z.string())])
    .transform(v =>
      (Array.isArray(v) ? v : [v])
        .flatMap(s => s.split(','))
        .map(s => s.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.enum(values)).min(1).max(values.length));
export const bool = z.enum(['true', 'false']).transform(v => v === 'true');

const personName = z
  .string()
  .trim()
  .refine(nameOk, 'Use 2 to 120 letters (spaces, dots, apostrophes and hyphens allowed)');
const mobile = z
  .string()
  .max(20)
  .transform((v, c) => {
    const m = normaliseMobile(v);
    if (!m) {
      c.addIssue({ code: 'custom', message: 'Enter a valid 10-digit mobile number' });
      return z.NEVER;
    }
    return m;
  });
const employeeCode = z.string().trim().refine(employeeCodeOk, '1 to 20 letters, digits, / or -');

const fields = {
  name: personName,
  mobile,
  employeeCode: employeeCode.nullable().optional(),
  gender: z.enum(GENDERS).nullable().optional(),
  dateOfBirth: ymd.nullable().optional(),
  photoFileId: id.nullable().optional(),
  category: z.enum(STAFF_CATEGORIES),
  designation: text(1, LIMITS.designationMax).nullable().optional(),
  employerType: z.enum(EMPLOYER_TYPES).optional(),
  vendorId: id.nullable().optional(),
  agencyStaffRef: text(1, LIMITS.agencyRefMax).nullable().optional(),
  joiningDate: ymd,
  defaultShiftName: text(LIMITS.shiftNameMin, LIMITS.shiftNameMax).nullable().optional(),
  defaultShiftStart: time.nullable().optional(),
  defaultShiftEnd: time.nullable().optional(),
  weeklyOffMask: z.number().int().min(0).max(127).optional(),
  emergencyContactName: personName.nullable().optional(),
  emergencyContactMobile: mobile.nullable().optional(),
  address: z.string().trim().max(LIMITS.addressMax).nullable().optional(),
  notes: z.string().trim().max(LIMITS.noteMax).nullable().optional(),
};

/** 8.3 POST `/staff`. */
export const create = z.object(fields).strict();
export type StaffCreateInput = z.infer<typeof create>;

/** 8.4 PATCH: any 8.3 field plus `version` (status, credentials and login fields are not editable here). */
export const patch = z.object(fields).partial().extend({ version }).strict();
export type StaffPatchInput = z.infer<typeof patch>;

/** 8.2 list query. */
export const list = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(LIMITS.pageMax).default(LIMITS.pageDefault),
    sortBy: z.enum(['name', 'joiningDate', 'category', 'createdAt']).default('name'),
    sortOrder: z.enum(['asc', 'desc']).optional(),
    q: z.string().trim().min(2).max(60).optional(),
    status: csvEnum(STAFF_STATUSES).optional(),
    category: csvEnum(STAFF_CATEGORIES).optional(),
    employerType: z.enum(EMPLOYER_TYPES).optional(),
    vendorId: qid.optional(),
    verificationStatus: z.enum(VERIFICATION_STATUSES).optional(),
    hasLogin: bool.optional(),
  })
  .strict();
export type StaffListQuery = z.infer<typeof list>;

/** 8.4 GET `?reveal=contacts`. */
export const detailQuery = z.object({ reveal: z.enum(['contacts']).optional() }).strict();
/** 8.4 DELETE, 8.5 suspend, 8.6 login-end, 8.8 blacklist / unblacklist. */
export const reasonBody = z.object({ reason, version }).strict();
/** 8.5 reactivate. */
export const versionBody = z.object({ version }).strict();
/** 8.5 exit. */
export const exitBody = z
  .object({ exitDate: ymd, exitReason: z.enum(EXIT_REASONS), reason, version })
  .strict();
/** 8.6 login invite. */
export const inviteBody = z
  .object({
    roleKey: z.enum(LOGIN_ROLE_KEYS),
    email: z.string().trim().toLowerCase().email().max(254).optional(),
    version,
  })
  .strict();
/** 8.7 regenerate: at least one of `passcode` and `qr`. */
export const regenerateBody = z
  .object({ passcode: z.boolean(), qr: z.boolean(), version })
  .strict()
  .refine(b => b.passcode || b.qr, { message: 'Choose the passcode, the QR or both', path: ['passcode'] });
