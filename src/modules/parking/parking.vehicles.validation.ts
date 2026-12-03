import { z } from 'zod';
import {
  ADMIN_DEACTIVATION_REASONS,
  DOC_TYPES,
  FUEL_TYPES,
  LIMITS,
  PLATE_FORMATS,
  VEHICLE_CLASSES,
  VEHICLE_STATUSES,
  VERIFY_DECISIONS,
} from './parking.constants';

/** Zod schemas of part 19.2 vehicles (8.11, 8.12, 8.19). Bodies and queries are `.strict()`; ids in params match `^[1-9]\d{0,19}$`. */
const idRe = /^[1-9]\d{0,19}$/;
export const idParam = z.object({ id: z.string().regex(idRe, 'Not a valid id').transform(Number) }).strict();
export const docParam = z
  .object({
    id: z.string().regex(idRe, 'Not a valid id').transform(Number),
    docType: z.enum(DOC_TYPES),
  })
  .strict();
const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const qid = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const ymd = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .refine(v => {
    const d = new Date(`${v}T00:00:00.000Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
  }, 'Not a real date');
const text = (max: number) => z.string().trim().min(1).max(max);
const version = z.number().int().positive();
/** `status=A,B` or repeated `status` → array of enum values. */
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
const bool = z.enum(['true', 'false']).transform(v => v === 'true');

const vehicleFields = {
  regNo: z.string().trim().min(LIMITS.regNoInputMin).max(LIMITS.regNoInputMax),
  vehicleClass: z.enum(VEHICLE_CLASSES),
  fuelType: z.enum(FUEL_TYPES).optional(),
  make: text(LIMITS.makeMax).nullable().optional(),
  model: text(LIMITS.makeMax).nullable().optional(),
  colour: text(LIMITS.colourMax).nullable().optional(),
  ownerResidentId: id.nullable().optional(),
  rcFileId: id.nullable().optional(),
  insuranceFileId: id.nullable().optional(),
  pucFileId: id.nullable().optional(),
  insuranceValidTo: ymd.nullable().optional(),
  pucValidTo: ymd.nullable().optional(),
};
const overLimitReason = z
  .string()
  .trim()
  .min(LIMITS.overLimitReasonMin)
  .max(LIMITS.overLimitReasonMax)
  .optional();

/** 8.11 POST (admin). */
export const adminCreate = z.object({ unitId: id, ...vehicleFields, overLimitReason }).strict();
/** 8.19 POST (resident): no `overLimitReason`. */
export const meCreate = z.object({ unitId: id, ...vehicleFields }).strict();
const patchFields = {
  regNo: vehicleFields.regNo.optional(),
  vehicleClass: vehicleFields.vehicleClass.optional(),
  fuelType: vehicleFields.fuelType,
  make: vehicleFields.make,
  model: vehicleFields.model,
  colour: vehicleFields.colour,
  ownerResidentId: vehicleFields.ownerResidentId,
  rcFileId: vehicleFields.rcFileId,
  insuranceFileId: vehicleFields.insuranceFileId,
  pucFileId: vehicleFields.pucFileId,
  insuranceValidTo: vehicleFields.insuranceValidTo,
  pucValidTo: vehicleFields.pucValidTo,
  version,
};
export const adminPatch = z.object({ ...patchFields, overLimitReason }).strict();
export const mePatch = z.object(patchFields).strict();
export const verify = z
  .object({
    version,
    decision: z.enum(VERIFY_DECISIONS),
    reason: z.string().trim().max(LIMITS.reasonMax).optional(),
  })
  .strict();
/** Block: the reason is checked by the service (`422 REASON_REQUIRED` when missing or too short). */
export const block = z
  .object({ version, reason: z.string().trim().max(LIMITS.reasonMax).optional() })
  .strict();
export const unblock = z.object({ version }).strict();
export const deactivate = z
  .object({
    version,
    reason: z.enum(ADMIN_DEACTIVATION_REASONS),
    note: z.string().trim().max(LIMITS.reasonMax).optional(),
  })
  .strict();
export const meDelete = z.object({ version: z.coerce.number().int().positive() }).strict();

const listFilters = {
  status: csvEnum(VEHICLE_STATUSES).optional(),
  unitId: qid.optional(),
  vehicleClass: z.enum(VEHICLE_CLASSES).optional(),
  fuelType: z.enum(FUEL_TYPES).optional(),
  plateFormat: z.enum(PLATE_FORMATS).optional(),
  q: z.string().trim().min(LIMITS.listQMin).max(LIMITS.makeMax).optional(),
  insuranceExpiring: z.literal('30').transform(Number).optional(),
  isOverLimit: bool.optional(),
  sortBy: z.enum(['createdAt', 'regNo', 'unitLabel', 'insuranceValidTo']).default('createdAt'),
  sortOrder: z.enum(['asc', 'desc']).default('desc'),
};
export const list = z
  .object({
    ...listFilters,
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();
export const exportQuery = z.object(listFilters).strict();
export const lookupQuery = z.object({ regNo: z.string().trim().min(1).max(LIMITS.regNoInputMax) }).strict();

export type VehicleCreateInput = z.infer<typeof adminCreate>;
export type VehiclePatchInput = z.infer<typeof adminPatch>;
export type VehicleListQuery = z.infer<typeof list>;
export type VehicleExportQuery = z.infer<typeof exportQuery>;
