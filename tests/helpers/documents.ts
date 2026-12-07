import {
  CertificateRequest,
  ComplianceItem,
  ComplianceOccurrence,
  Document,
  DocumentFolder,
  DocumentJob,
  DocumentVersion,
  MemberRegisterEntry,
  Nomination,
  NotificationTemplate,
  RuleViolation,
  ShareCertificate,
  Society,
  SocietyRule,
} from '../../src/models';
import { setNow } from '../../src/lib/clock';
import { dropTemplateCache } from '../../src/modules/communication/communication.templates';
import { nextPlaceholderFileId, placeholderFiles } from '../../src/modules/societies/societies.ports';
import { registerResidents } from '../../src/modules/residents/residents.public';
import {
  CATEGORY_RETENTION,
  NOTIFY,
  type AccessMode,
  type CertificateRequestStatus,
  type CertificateType,
  type ComplianceItemType,
  type DocumentCategory,
  type DocumentJobKind,
  type DocumentsFilePurpose,
  type MemberClass,
  type OccurrenceStatus,
  type RuleStatus,
  type ShareCertificateStatus,
  type ViolationStatus,
} from '../../src/modules/documents/documents.constants';
import {
  documentsPortCalls,
  placeholderDocumentLinks,
  setDocumentsPorts,
} from '../../src/modules/documents/documents.ports';
import { registerDocuments } from '../../src/modules/documents/documents.public';
import type { Ctx } from '../../src/types/context';
import { as, login, memberUser } from './access';
import { residentUser } from './residents';
import { makeBuilding, makeUnit, resetSetup, setupSociety } from './society-setup';
import { sctx } from './staff';

export { sctx };

/**
 * Module 23 test helpers. `resetDocuments()` in `beforeAll` / `beforeEach`; `docWorld(plan)` builds a society with towers A and B, three
 * owners with logins (A-101, A-102, B-101), one empty flat (B-102), the chairman (HTTP + Ctx), a secretary, a treasurer, a committee member,
 * and an auditor who can sign in. The clock is frozen at 2026-12-07 10:00 IST (a Monday). Factories insert rows directly
 * (no HTTP, no services) with values that pass every CHECK, so the parts can test in parallel without each other's services (README rule 8).
 */
export async function resetDocuments(): Promise<void> {
  await resetSetup();
  setDocumentsPorts();
  documentsPortCalls.length = 0;
  placeholderDocumentLinks.clear();
  placeholderFiles.clear();
  registerResidents(); // resident routes read the unit links through module 09 (ctx.unitIds)
  registerDocuments();
  // resetAll() keeps notification_templates (a platform seed): drop module 23 rows so the lazy path re-creates them from the definitions
  await NotificationTemplate.destroy({ where: { templateKey: Object.values(NOTIFY) } });
  dropTemplateCache();
  setNow('2026-12-07T04:30:00Z');
}

type Client = ReturnType<typeof as>;
export interface Member {
  userId: number;
  name: string;
  c: Client;
  ctx: Ctx;
}
export interface Owner {
  userId: number;
  name: string;
  c: Client;
  unitId: number;
  residentId: number;
}
export interface DocWorld {
  society: Society;
  sid: number;
  /** The chairman (Ctx). */
  admin: Ctx;
  adminId: number;
  /** The chairman (HTTP). */
  c: Client;
  secretary: Member;
  treasurer: Member;
  committee: Member;
  auditor: Member;
  buildings: { A: number; B: number };
  units: { id: number; label: string }[];
  /** A-101, A-102, B-101 owners with logins. */
  owners: Owner[];
  /** B-102: no resident. */
  emptyUnitId: number;
}

export async function docWorld(plan: 'STARTER' | 'STANDARD' | 'PREMIUM' = 'PREMIUM'): Promise<DocWorld> {
  const { society, c, user } = await setupSociety({ plan, name: 'Documents CHS' });
  const sid = society.id!;
  const a = await makeBuilding(c, { code: 'A' });
  const b = await makeBuilding(c, { code: 'B' });
  const units = [
    await makeUnit(c, a.id, '101', 1),
    await makeUnit(c, a.id, '102', 1),
    await makeUnit(c, b.id, '101', 1),
    await makeUnit(c, b.id, '102', 1),
  ];
  const member = async (roleKey: string, name: string): Promise<Member> => {
    const u = await memberUser(society, roleKey, { name });
    return { userId: u.id, name, c: as(await login(u)), ctx: sctx(society, u.id, { name }) };
  };
  const secretary = await member('secretary', 'Secretary');
  const treasurer = await member('treasurer', 'Treasurer');
  const committee = await member('committee_member', 'Committee Member');
  const auditor = await member('auditor', 'Auditor');
  const owners: Owner[] = [];
  const names = ['Owner One', 'Owner Two', 'Owner Three'];
  for (let i = 0; i < 3; i++) {
    const r = await residentUser(society, units[i]!.id, { name: names[i] });
    owners.push({
      userId: r.user.id,
      name: names[i]!,
      c: r.c,
      unitId: units[i]!.id,
      residentId: r.resident.id!,
    });
  }
  return {
    society,
    sid,
    admin: sctx(society, user.id, { name: 'Chair' }),
    adminId: user.id,
    c,
    secretary,
    treasurer,
    committee,
    auditor,
    buildings: { A: a.id, B: b.id },
    units: units.map(u => ({ id: u.id, label: u.label })),
    owners,
    emptyUnitId: units[3]!.id,
  };
}

// ------------------------------------------------------------------ files (module 01 placeholder)
/** A CLEAN placeholder file of the society (purpose `DOCUMENT` unless given), uploaded by `ownerUserId`. */
export function makeFile(
  societyId: number,
  o: Partial<{
    purpose: DocumentsFilePurpose;
    name: string;
    contentType: string;
    ownerUserId: number | null;
    bytes: number;
  }> = {},
): number {
  const fileId = nextPlaceholderFileId();
  placeholderFiles.set(fileId, {
    fileId,
    societyId,
    purpose: o.purpose ?? 'DOCUMENT',
    name: o.name ?? `file-${fileId}.pdf`,
    contentType: o.contentType ?? 'application/pdf',
    content: Buffer.alloc(o.bytes ?? 64, 1),
    ownerUserId: o.ownerUserId ?? null,
    status: 'CLEAN',
  });
  return fileId;
}

// ------------------------------------------------------------------ factories (direct inserts)
let seq = 0;
const next = () => ++seq;
const code16 = (n: number) => `TESTCODE${String(n).padStart(8, '0')}`;

export async function makeFolder(
  societyId: number,
  o: Partial<{
    parent: DocumentFolder | null;
    name: string;
    accessMode: AccessMode;
    roleKeys: string[] | null;
    systemKey: string | null;
    legalHold: boolean;
  }> = {},
): Promise<DocumentFolder> {
  const mode = o.accessMode ?? 'COMMITTEE_ONLY';
  return DocumentFolder.create({
    societyId,
    parentId: o.parent?.id ?? null,
    name: o.name ?? `Folder ${next()}`,
    description: null,
    systemKey: o.systemKey ?? null,
    accessMode: mode,
    roleKeys: mode === 'ROLES' ? (o.roleKeys ?? ['treasurer']) : null,
    depth: o.parent ? o.parent.depth + 1 : 1,
    sortOrder: 0,
    legalHold: o.legalHold ?? false,
    legalHoldReason: o.legalHold ? 'Held for the test run' : null,
    legalHoldAt: o.legalHold ? new Date('2026-12-07T04:30:00Z') : null,
    createdBy: null,
    updatedBy: null,
  } as never);
}

/** A document with `versions` versions (the last is current). */
export async function makeDocument(
  folder: DocumentFolder,
  o: Partial<{
    title: string;
    category: DocumentCategory;
    financialYear: string | null;
    validFrom: string | null;
    validUntil: string | null;
    status: 'ACTIVE' | 'ARCHIVED' | 'PURGED';
    versions: number;
    createdBy: number | null;
    source: { module: string; type: string; id: number } | null;
    extra: Record<string, unknown>;
  }> = {},
): Promise<Document> {
  const category = o.category ?? 'OTHER';
  const status = o.status ?? 'ACTIVE';
  const doc = await Document.create({
    societyId: folder.societyId,
    folderId: folder.id,
    title: o.title ?? `Document ${next()}`,
    category,
    tags: [],
    financialYear: o.financialYear ?? (['FINANCIAL', 'AUDIT_REPORT'].includes(category) ? '2025-26' : null),
    validFrom: o.validFrom ?? null,
    validUntil: o.validUntil ?? null,
    versionCount: 0,
    status,
    archivedAt: status === 'ACTIVE' ? null : new Date('2026-12-01T04:30:00Z'),
    archiveReason: status === 'ACTIVE' ? null : 'Archived for the test run',
    purgedAt: status === 'PURGED' ? new Date('2026-12-02T04:30:00Z') : null,
    retentionClass: CATEGORY_RETENTION[category],
    sourceModule: o.source?.module ?? null,
    sourceType: o.source?.type ?? null,
    sourceId: o.source?.id ?? null,
    createdBy: o.createdBy ?? null,
    updatedBy: null,
    ...(o.extra ?? {}),
  } as never);
  const count = o.versions ?? 1;
  let last: DocumentVersion | null = null;
  for (let v = 1; v <= count; v++)
    last = await DocumentVersion.create({
      societyId: folder.societyId,
      documentId: doc.id,
      versionNo: v,
      fileId: makeFile(folder.societyId),
      fileName: `v${v}.pdf`,
      mimeType: 'application/pdf',
      sizeBytes: 64,
      createdBy: o.createdBy ?? null,
    } as never);
  await doc.update({ currentVersionId: last?.id ?? null, versionCount: count } as never);
  return doc;
}

export async function makeMemberEntry(
  societyId: number,
  unitId: number,
  residentId: number,
  o: Partial<{
    memberClass: MemberClass;
    registerNo: number;
    name: string;
    shares: { from: number; to: number } | null;
    status: 'ACTIVE' | 'CEASED';
    admissionDate: string;
  }> = {},
): Promise<MemberRegisterEntry> {
  const memberClass = o.memberClass ?? 'ORDINARY';
  const shares = memberClass === 'ORDINARY' ? (o.shares === undefined ? { from: 1, to: 5 } : o.shares) : null;
  const ceased = o.status === 'CEASED';
  return MemberRegisterEntry.create({
    societyId,
    registerNo: o.registerNo ?? next(),
    unitId,
    residentId,
    memberClass,
    memberName: o.name ?? 'Member Name',
    address: 'Flat A-101, Documents CHS',
    admissionDate: o.admissionDate ?? '2020-04-01',
    entryDate: o.admissionDate ?? '2020-04-01',
    sharesHeld: shares ? shares.to - shares.from + 1 : 0,
    shareNoFrom: shares?.from ?? null,
    shareNoTo: shares?.to ?? null,
    status: o.status ?? 'ACTIVE',
    ceasedOn: ceased ? '2026-11-30' : null,
    cessationReason: ceased ? 'SOLD' : null,
    createdBy: null,
    updatedBy: null,
  } as never);
}

export async function makeShareCertificate(
  entry: MemberRegisterEntry,
  o: Partial<{
    status: ShareCertificateStatus;
    from: number;
    count: number;
    certificateNo: string | null;
  }> = {},
): Promise<ShareCertificate> {
  const status = o.status ?? 'ISSUED';
  const count = o.count ?? 5;
  const from = o.from ?? 1;
  const issued = !['DRAFT', 'PENDING_APPROVAL'].includes(status);
  const n = next();
  return ShareCertificate.create({
    societyId: entry.societyId,
    unitId: entry.unitId,
    certificateType: 'ORIGINAL',
    certificateNo:
      o.certificateNo !== undefined ? o.certificateNo : issued ? `SHR/${String(n).padStart(6, '0')}` : null,
    status,
    holdersJson: [
      {
        registerEntryId: entry.id,
        residentId: entry.residentId,
        name: entry.memberName,
        memberClass: entry.memberClass,
      },
    ],
    holderNames: entry.memberName,
    sharesCount: count,
    shareNoFrom: from,
    shareNoTo: from + count - 1,
    faceValuePaise: 5000,
    totalValuePaise: count * 5000,
    paidUpPaise: count * 5000,
    issueDate: issued ? '2020-04-01' : null,
    cancelReason: status === 'CANCELLED' ? 'Cancelled for the test run' : null,
    verifyCode: issued ? code16(n) : null,
    createdBy: null,
    updatedBy: null,
  } as never);
}

/** One nomination set (`setNo`) of `nominees` rows whose shares add up to 100. */
export async function makeNomination(
  entry: MemberRegisterEntry,
  o: Partial<{
    setNo: number;
    nominees: number;
    status: 'ACTIVE' | 'SUPERSEDED' | 'REVOKED' | 'EFFECTED';
  }> = {},
): Promise<Nomination[]> {
  const count = o.nominees ?? 1;
  const out: Nomination[] = [];
  for (let i = 1; i <= count; i++)
    out.push(
      await Nomination.create({
        societyId: entry.societyId,
        memberEntryId: entry.id,
        unitId: entry.unitId,
        setNo: o.setNo ?? 1,
        seqNo: i,
        nomineeName: `Nominee ${i}`,
        relationship: 'SPOUSE',
        nomineeAddress: 'Flat A-101, Documents CHS',
        nomineeMobile: '9876543210',
        sharePercent:
          i === count
            ? (100 - Math.floor(100 / count) * (count - 1)).toFixed(4)
            : Math.floor(100 / count).toFixed(4),
        nominationDate: '2024-01-15',
        status: o.status ?? 'ACTIVE',
        revokedOn: o.status === 'REVOKED' ? '2026-12-01' : null,
        revokeReason: o.status === 'REVOKED' ? 'Revoked for the test run' : null,
        effectedOn: o.status === 'EFFECTED' ? '2026-12-01' : null,
        createdBy: null,
        updatedBy: null,
      } as never),
    );
  return out;
}

export async function makeRule(
  societyId: number,
  o: Partial<{
    ruleKey: string;
    versionNo: number;
    status: RuleStatus;
    isFineable: boolean;
    defaultFinePaise: number;
    maxFinePaise: number;
    isSystem: boolean;
    createdBy: number | null;
  }> = {},
): Promise<SocietyRule> {
  const status = o.status ?? 'PUBLISHED';
  const fineable = o.isFineable ?? true;
  return SocietyRule.create({
    societyId,
    ruleKey: o.ruleKey ?? `RULE_${next()}`,
    versionNo: o.versionNo ?? 1,
    title: 'Quiet hours',
    category: 'NOISE',
    body: 'No loud music between 10 pm and 7 am.',
    status,
    effectiveFrom: status === 'DRAFT' ? null : '2026-12-01',
    publishedAt: status === 'DRAFT' ? null : new Date('2026-12-01T04:30:00Z'),
    retiredAt: status === 'RETIRED' ? new Date('2026-12-05T04:30:00Z') : null,
    retireReason: status === 'RETIRED' ? 'Retired for the test run' : null,
    isFineable: fineable,
    defaultFinePaise: fineable ? (o.defaultFinePaise ?? 50_000) : 0,
    maxFinePaise: fineable ? (o.maxFinePaise ?? 200_000) : 0,
    escalation: [],
    isSystem: o.isSystem ?? false,
    createdBy: o.createdBy ?? null,
    updatedBy: null,
  } as never);
}

export async function makeViolation(
  rule: SocietyRule,
  unitId: number,
  o: Partial<{
    status: ViolationStatus;
    reportedByUserId: number | null;
    finePaise: number;
    ref: { type: string; id: number } | null;
  }> = {},
): Promise<RuleViolation> {
  const status = o.status ?? 'REPORTED';
  const decided = !['REPORTED', 'NOTICE_SENT', 'HEARING_SCHEDULED'].includes(status);
  const decision = !decided
    ? null
    : status === 'WARNED'
      ? 'WARN'
      : status === 'DISMISSED'
        ? 'DISMISS'
        : 'FINE';
  const fine = decision === 'FINE' ? (o.finePaise ?? 50_000) : 0;
  return RuleViolation.create({
    societyId: rule.societyId,
    unitId,
    ruleId: rule.id,
    ruleKey: rule.ruleKey,
    ruleVersionNo: rule.versionNo,
    source: o.ref ? 'SYSTEM' : 'ADMIN',
    refType: o.ref?.type ?? null,
    refId: o.ref?.id ?? null,
    status,
    occurredOn: '2026-12-05',
    description: 'Loud music after 11 pm on Saturday',
    reportedByUserId: o.reportedByUserId ?? null,
    reportedAt: new Date('2026-12-05T18:00:00Z'),
    noticeIssuedAt: status === 'REPORTED' ? null : new Date('2026-12-06T04:30:00Z'),
    noticeMessage: status === 'REPORTED' ? null : 'Please explain the noise complaint',
    responseDueOn: status === 'REPORTED' ? null : '2026-12-13',
    decision,
    decidedOn: decided ? '2026-12-07' : null,
    finePaise: fine,
    baseFinePaise: fine,
    createdBy: null,
    updatedBy: null,
  } as never);
}

export async function makeComplianceItem(
  societyId: number,
  o: Partial<{
    title: string;
    itemType: ComplianceItemType;
    anchorDate: string;
    ownerUserId: number | null;
    source: { module: string; type: string; id: number } | null;
    status: 'ACTIVE' | 'PAUSED' | 'CLOSED';
  }> = {},
): Promise<ComplianceItem> {
  const source = o.source ?? null;
  return ComplianceItem.create({
    societyId,
    title: o.title ?? `Compliance ${next()}`,
    category: 'SAFETY',
    itemType: o.itemType ?? 'FIRE_NOC',
    recurrence: source ? 'SOURCE' : 'YEARLY',
    anchorDate: source ? null : (o.anchorDate ?? '2027-01-31'),
    leadDays: 30,
    reminderDays: [30, 7, 1],
    evidenceRequired: true,
    ownerUserId: o.ownerUserId ?? null,
    sourceModule: source?.module ?? null,
    sourceType: source?.type ?? null,
    sourceId: source?.id ?? null,
    status: o.status ?? 'ACTIVE',
    closedAt: o.status === 'CLOSED' ? new Date('2026-12-01T04:30:00Z') : null,
    createdBy: null,
    updatedBy: null,
  } as never);
}

export async function makeOccurrence(
  item: ComplianceItem,
  o: Partial<{ dueDate: string; status: OccurrenceStatus; periodLabel: string }> = {},
): Promise<ComplianceOccurrence> {
  const status = o.status ?? 'UPCOMING';
  return ComplianceOccurrence.create({
    societyId: item.societyId,
    itemId: item.id,
    dueDate: o.dueDate ?? '2027-01-31',
    periodLabel: o.periodLabel ?? 'FY 2026-27',
    status,
    completedOn: status === 'COMPLETED' ? '2026-12-01' : null,
    notApplicableReason: status === 'NOT_APPLICABLE' ? 'Not applicable to this society' : null,
    createdBy: null,
    updatedBy: null,
  } as never);
}

export async function makeCertificateRequest(
  societyId: number,
  unitId: number,
  residentId: number,
  o: Partial<{
    certificateType: CertificateType;
    status: CertificateRequestStatus;
    feePaise: number;
    requesterUserId: number | null;
  }> = {},
): Promise<CertificateRequest> {
  const type = o.certificateType ?? 'NO_DUES';
  const status = o.status ?? 'PENDING_APPROVAL';
  const issued = ['APPROVED', 'ISSUED', 'REVOKED'].includes(status) && type !== 'SHARE_DUPLICATE';
  const n = next();
  return CertificateRequest.create({
    societyId,
    unitId,
    certificateType: type,
    requesterResidentId: residentId,
    requesterUserId: o.requesterUserId ?? null,
    requesterRole: 'OWNER',
    raisedBy: 'RESIDENT',
    details: type === 'NO_DUES' ? {} : type === 'ADDRESS_PROOF' ? { addressUse: 'Bank KYC' } : {},
    status,
    duesPolicy: 'REQUIRE_CLEAR',
    feePaise: o.feePaise ?? 0,
    certificateNo: issued ? `CRT/2026-27/${String(n).padStart(6, '0')}` : null,
    issuedOn: issued ? '2026-12-07' : null,
    verifyCode: issued ? code16(100_000 + n) : null,
    pdfStatus: status === 'ISSUED' ? 'READY' : 'NOT_APPLICABLE',
    revokedAt: status === 'REVOKED' ? new Date('2026-12-07T04:30:00Z') : null,
    revokeReason: status === 'REVOKED' ? 'Revoked for the test run' : null,
    createdBy: null,
    updatedBy: null,
  } as never);
}

export async function makeDocumentJob(
  societyId: number,
  o: Partial<{
    kind: DocumentJobKind;
    status: 'QUEUED' | 'RUNNING' | 'READY' | 'FAILED';
    requestedBy: number | null;
  }> = {},
): Promise<DocumentJob> {
  const status = o.status ?? 'QUEUED';
  return DocumentJob.create({
    societyId,
    kind: o.kind ?? 'REGISTER_EXPORT',
    params:
      o.kind === 'REGISTER_EXPORT' || !o.kind
        ? { register: 'MEMBERS', format: 'CSV' }
        : { financialYears: ['2025-26'] },
    status,
    fileId: status === 'READY' ? makeFile(societyId, { purpose: 'EXPORT_FILE' }) : null,
    requestedBy: o.requestedBy ?? null,
  } as never);
}
