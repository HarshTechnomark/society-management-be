import { z } from 'zod';
import { ACCESS_MODES, DOCUMENT_CATEGORIES, LIMITS, PACK_KINDS } from './documents.constants';
import {
  financialYear,
  id,
  optText,
  page,
  q,
  qid,
  reasonOf,
  sortBy,
  tag,
  tags,
  text,
  title,
  version,
  ymd,
} from './documents.validation';

/** Part 23.1 schemas: folders, documents, versions, packs, resident library (8.3, 8.4). */
const folderName = text(1, LIMITS.folderNameMax).refine(
  v => !/[/\\]/.test(v),
  'A folder name cannot hold / or \\',
);
const roleKeys = z
  .array(z.string().trim().min(1).max(50))
  .min(1)
  .max(LIMITS.folderRoleKeysMax)
  .refine(a => new Set(a).size === a.length, 'Role keys must be distinct');
const rolesRule = (v: { accessMode?: string; roleKeys?: string[] | null }) =>
  v.accessMode === 'ROLES' ? !!v.roleKeys?.length : v.roleKeys === undefined || v.roleKeys === null;

export const folderCreate = z
  .object({
    parentId: id.nullable().optional(),
    name: folderName,
    description: optText(LIMITS.folderDescriptionMax),
    accessMode: z.enum(ACCESS_MODES).optional(),
    roleKeys: roleKeys.nullable().optional(),
  })
  .strict()
  .refine(
    v => (v.accessMode === undefined ? v.roleKeys === undefined || v.roleKeys === null : rolesRule(v)),
    {
      message: 'Role keys are required for ROLES and not allowed otherwise',
      path: ['roleKeys'],
    },
  );
export const folderPatch = z
  .object({
    version,
    name: folderName.optional(),
    description: optText(LIMITS.folderDescriptionMax),
    accessMode: z.enum(ACCESS_MODES).optional(),
    roleKeys: roleKeys.nullable().optional(),
    parentId: id.nullable().optional(),
    sortOrder: z.number().int().min(0).max(9999).optional(),
  })
  .strict()
  .refine(v => v.accessMode === undefined || rolesRule(v), {
    message: 'Role keys are required for ROLES and not allowed otherwise',
    path: ['roleKeys'],
  });
export const folderDelete = z.object({ version: version.optional() }).strict();
export const holdBody = reasonOf(LIMITS.holdReasonMin);

export const documentList = z
  .object({
    folderId: qid.optional(),
    category: z.enum(DOCUMENT_CATEGORIES).optional(),
    status: z.enum(['ACTIVE', 'ARCHIVED', 'PURGED']).optional(),
    financialYear: financialYear.optional(),
    expiringInDays: z.coerce.number().int().min(1).max(365).optional(),
    tag: tag.optional(),
    q: z.string().trim().min(LIMITS.searchMin).max(LIMITS.searchMax).optional(),
    ...page,
    sortBy: sortBy(['createdAt', 'title', 'validUntil', 'financialYear']),
  })
  .strict();
const validity = {
  validFrom: ymd.nullable().optional(),
  validUntil: ymd.nullable().optional(),
};
const validityOrder = (v: { validFrom?: string | null; validUntil?: string | null }) =>
  !v.validFrom || !v.validUntil || v.validUntil >= v.validFrom;
export const documentCreate = z
  .object({
    folderId: id,
    title,
    category: z.enum(DOCUMENT_CATEGORIES),
    description: optText(LIMITS.descriptionMax),
    tags: tags.optional(),
    documentNo: optText(LIMITS.documentNoMax),
    financialYear: financialYear.nullable().optional(),
    ...validity,
    fileId: id,
    changeNote: optText(LIMITS.changeNoteMax),
  })
  .strict()
  .refine(validityOrder, { message: 'Valid until must be on or after valid from', path: ['validUntil'] })
  .refine(v => !['FINANCIAL', 'AUDIT_REPORT'].includes(v.category) || !!v.financialYear, {
    message: 'Financial year is required for this category',
    path: ['financialYear'],
  });
export const documentPatch = z
  .object({
    version,
    title: title.optional(),
    category: z.enum(DOCUMENT_CATEGORIES).optional(),
    description: optText(LIMITS.descriptionMax),
    tags: tags.optional(),
    documentNo: optText(LIMITS.documentNoMax),
    financialYear: financialYear.nullable().optional(),
    ...validity,
    folderId: id.optional(),
  })
  .strict()
  .refine(validityOrder, { message: 'Valid until must be on or after valid from', path: ['validUntil'] });
export const versionAdd = z
  .object({ version, fileId: id, changeNote: optText(LIMITS.changeNoteMax), ...validity })
  .strict()
  .refine(validityOrder, { message: 'Valid until must be on or after valid from', path: ['validUntil'] });
export const versionRestore = z.object({ version, changeNote: optText(LIMITS.changeNoteMax) }).strict();
export const downloadQuery = z
  .object({
    versionNo: z.coerce.number().int().min(1).max(LIMITS.versionsMax).optional(),
    disposition: z.enum(['inline', 'attachment']).optional(),
  })
  .strict();
export const archiveBody = z
  .object({ version, reason: text(LIMITS.archiveReasonMin, LIMITS.reasonMax) })
  .strict();
export const unarchiveBody = z.object({ version }).strict();
export const accessLogQuery = z.object({ page: page.page, limit: page.limit }).strict();
export const expiringQuery = z
  .object({ days: z.coerce.number().int().min(1).max(365).default(60), page: page.page, limit: page.limit })
  .strict();
export const packCreate = z
  .object({
    kind: z.enum(PACK_KINDS),
    financialYears: z
      .array(financialYear)
      .min(1)
      .max(LIMITS.packFinancialYearsMax)
      .refine(a => new Set(a).size === a.length, 'Financial years must be distinct')
      .optional(),
  })
  .strict();
export const myDocumentList = z
  .object({ folderId: qid.optional(), q: q.optional(), page: page.page, limit: page.limit })
  .strict();
export type FolderCreate = z.infer<typeof folderCreate>;
export type FolderPatch = z.infer<typeof folderPatch>;
export type DocumentListQuery = z.infer<typeof documentList>;
export type DocumentCreate = z.infer<typeof documentCreate>;
export type DocumentPatch = z.infer<typeof documentPatch>;
export type PackCreate = z.infer<typeof packCreate>;
