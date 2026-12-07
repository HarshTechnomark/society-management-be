import type { Transaction } from 'sequelize';
import type { Ctx } from '../../types/context';
import { assertDocumentsPortsReady, documentsPorts } from './documents.ports';
import { registerDocumentsTemplates } from './documents.notify.templates';
import { registerDocumentsExports } from './documents.exports';
import { registerDocumentsPurge } from './documents.purge';
import { registerDocumentsLifecycle } from './documents.lifecycle';
import { registerDocumentsJobs } from './documents.jobs';
import { registerCertificateLifecycle } from './documents.certificates.lifecycle';
import { registerRegistersLifecycle } from './documents.registers.lifecycle';
import { currentForUnit } from './documents.shares.service';
import { onOwnershipTransferred } from './documents.registers.transfer';
import { archiveBySource, currentVersionDownloadUrl } from './documents.library.source';
import { createFromSource } from './documents.violations.service';
import { registerViolationsLifecycle } from './documents.violations.lifecycle';
import * as complianceSource from './documents.compliance.source';
import type { DocumentCategory } from './documents.constants';

/**
 * Public API of module 23 (8.11). Other modules import ONLY this file. Every function runs in the caller's transaction, is idempotent for the
 * same arguments and writes its own audit rows with the caller as actor. Signatures are fixed by the foundation; bodies belong to the parts
 * (501 until then). The callers of modules 09, 19, 21 and 22 keep their own placeholder ports until `wireDocumentsPorts()` (README rule 11).
 */
export interface ShareCertificateBrief {
  id: number;
  certificateNo: string;
  certificateType: string;
  holderNames: string;
  sharesCount: number;
  shareNoFrom: number;
  shareNoTo: number;
  issueDate: string;
}
export interface ReportOpts {
  page?: number;
  limit?: number;
  [k: string]: unknown;
}

export const documents = {
  /** 23.1 (module 22 minutes, notices, election reports; 23.2 / 23.3 / 23.5 through the `library` seam). */
  fileFromSource: (
    ctx: Ctx,
    input: {
      sourceModule: string;
      sourceType: string;
      sourceId: number;
      folderKey: string;
      title: string;
      category: DocumentCategory;
      fileId: number;
      financialYear?: string;
      changeNote?: string;
    },
    t: Transaction | null,
  ): Promise<{ documentId: number; versionNo: number }> =>
    documentsPorts().library.fileFromSource(ctx, input, t),
  /** 23.1: archive the documents filed from a source (`force` passes a legal hold only for the owner module's own cancel). */
  archiveBySource: (
    ctx: Ctx,
    input: { sourceModule: string; sourceType: string; sourceId: number; reason: string; force?: boolean },
    t: Transaction,
  ): Promise<void> => archiveBySource(ctx, input, t),
  /** Integration (module 22 minutes download): a short-lived link to the current version; null when unknown or purged. */
  downloadUrl: (documentId: number, ttlMinutes: number): Promise<{ url: string; expiresAt: Date } | null> =>
    currentVersionDownloadUrl(documentId, ttlMinutes),
};

export const shareCertificates = {
  /** 23.3 (module 09): the unit's ISSUED certificate or null. */
  currentForUnit: (societyId: number, unitId: number): Promise<ShareCertificateBrief | null> =>
    currentForUnit(societyId, unitId),
  /** 23.3 (module 09 transfer completion, BR-23-41): cease sellers, admit buyers, endorse / draft the certificate. */
  onOwnershipTransferred: (
    ctx: Ctx,
    input: {
      transferId: number;
      unitId: number;
      effectiveDate: string;
      transferType: string;
      sellerResidentIds: number[];
      buyers: { residentId: number; isPrimary: boolean }[];
    },
    t: Transaction,
  ): Promise<{ registerEntryIds: number[]; shareCertificateId: number | null }> =>
    onOwnershipTransferred(ctx, input, t),
};

export const ruleViolations = {
  /** 23.4 (modules 19 and 09): a SYSTEM violation decided by the caller, in its transaction (BR-23-51). */
  create: (
    ctx: Ctx,
    input: {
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
    },
    t: Transaction,
  ): Promise<{ id: number; invoiceId: number | null; invoiceNo: string | null }> =>
    createFromSource(ctx, input, t),
};

export const compliance = {
  /** 23.5 (module 21 asset certificates, BR-23-69). */
  upsertFromSource: (
    ctx: Ctx,
    input: {
      sourceModule: string;
      sourceType: string;
      sourceId: number;
      itemType: string;
      title: string;
      dueDate: string;
      reference?: string | null;
    },
    t: Transaction,
  ): Promise<{ complianceItemId: number | null }> => complianceSource.upsertFromSource(ctx, input, t),
  /** 23.5 (BR-23-70). */
  closeFromSource: (
    ctx: Ctx,
    input: { sourceModule: string; sourceType: string; sourceId: number },
    t: Transaction,
  ): Promise<void> => complianceSource.closeFromSource(ctx, input, t),
  /** 23.5 (module 22 AGM minutes, BR-23-70). */
  completeFromSource: (
    ctx: Ctx,
    input: {
      itemType: string;
      completedOn: string;
      reference?: string;
      evidenceDocumentId?: number;
      note?: string;
      sourceModule: string;
    },
    t: Transaction,
  ): Promise<{ occurrenceId: number } | null> => complianceSource.completeFromSource(ctx, input, t),
};

export const complianceReports = {
  /** 23.5 (module 24): occurrences with their status as of `asOf`; `totals` per status. */
  status: (
    societyId: number,
    asOf: string,
    q: Record<string, unknown>,
    opts: ReportOpts,
  ): Promise<{ rows: object[]; total: number; totals?: object }> =>
    complianceSource.reportStatus(societyId, asOf, q, opts),
  expiringCount: (societyId: number, withinDays: number): Promise<{ expiring: number; overdue: number }> =>
    complianceSource.expiringCount(societyId, withinDays),
};

export const documentsHooks = {
  /** 23.5 (module 03 `endMember`, BR-23-71): owners and backups set to null, the Secretary notified. */
  onMemberEnded: (societyId: number, userId: number, t: Transaction): Promise<void> =>
    complianceSource.onMemberEnded(societyId, userId, t),
  /** Module 02 (9.2): nothing is deleted; ids keep pointing at the kept `users` row ("Former user"). */
  async onUserAnonymised(_userId: number, _t: Transaction): Promise<void> {
    // register and nominee data belong to the society, not to the account
  },
};

/**
 * Start-up hook (call after `registerSocieties()`, `registerCommunication()` and `registerApprovals()`; done in `server.ts`, `worker.ts` and
 * `npm run seed`). Idempotent: templates, export provider, purge and retention handlers, the three approval types, jobs.
 */
export function registerDocuments(): void {
  assertDocumentsPortsReady();
  registerDocumentsTemplates();
  registerDocumentsExports();
  registerDocumentsPurge();
  registerDocumentsLifecycle();
  registerCertificateLifecycle(); // 23.2: CERTIFICATE_REQUEST decision seam
  registerRegistersLifecycle(); // 23.3: SHARE_CERTIFICATE_ACTION decision seam
  registerViolationsLifecycle(); // 23.4: FINE_WAIVER decision seam
  registerDocumentsJobs();
}
