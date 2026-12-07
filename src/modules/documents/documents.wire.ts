import { setResidentPart3Ports } from '../residents/residents.part3.ports';
import { setParkingPorts } from '../parking/parking.ports';
import { setVendorsPorts } from '../vendors/vendors.ports';
import { setGovernancePorts } from '../governance/governance.ports';
import { setAccessPorts } from '../access-control/access-control.ports';
import { AppError } from '../../utils/errors';
import { ERR } from './documents.constants';
import { compliance, documents, documentsHooks, ruleViolations, shareCertificates } from './documents.public';

/**
 * Caller adapters (README section 0, D12, D13, Q2): replace the placeholder ports of modules 09, 19, 21 and 22 with module 23's public API.
 * NOT CALLED by the foundation (README rule 11): the integrator adds `wireDocumentsPorts()` to `server.ts`, `worker.ts` and `scripts/seed.ts`
 * after `wireApprovalsPorts()` once 23.1–23.5 are merged, then runs the module 09, 19, 21 and 22 tests. Until then every caller keeps its stub.
 */
/**
 * Q1 (coordinator decision): a system fine of module 09 (and 19) must not fail or roll back the caller when the society has not published the
 * rule (RENOVATION is seeded as a draft; PARKING can be retired). `RULE_NOT_FOUND` is thrown by a plain read before any module 23 write
 * (only the idempotent rule seed may run first), so the caller's transaction stays usable and the caller keeps its own record. Null = skipped.
 */
async function unlessRuleUnpublished<T>(run: () => Promise<T>): Promise<T | null> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof AppError && e.code === ERR.ruleNotFound) return null;
    throw e;
  }
}

export function wireDocumentsPorts(): void {
  // module 09 (residents part 3): renovation fines, share certificate of a unit, ownership transfer hand-off
  setResidentPart3Ports({
    ruleViolations: {
      // Q1: no rule violation (and no module 23 invoice) while RENOVATION is not published; module 09 keeps its own violation record
      create: async (ctx, input, t) => {
        await unlessRuleUnpublished(() => ruleViolations.create(ctx, input, t));
      },
    },
    shareCertificates: {
      currentForUnit: (societyId, unitId) => shareCertificates.currentForUnit(societyId, unitId),
      // Q2: `sharePercent` is not used by the register (share numbers move with the certificate)
      onOwnershipTransferred: async (ctx, input, t) => {
        await shareCertificates.onOwnershipTransferred(
          ctx,
          {
            transferId: input.transferId,
            unitId: input.unitId,
            effectiveDate: input.effectiveDate,
            transferType: input.transferType,
            sellerResidentIds: input.sellerResidentIds,
            buyers: input.buyers.map(b => ({ residentId: b.residentId, isPrimary: b.isPrimary })),
          },
          t,
        );
      },
    },
  });
  // module 19 (parking): system fines for parking violations
  setParkingPorts({
    ruleViolations: {
      // Q1 does not arise: PARKING is a system rule, seeded PUBLISHED by `ensureRulesSeeded` and never retirable (409 RULE_SYSTEM_PROTECTED);
      // module 19's `ck_pv_fine` needs the rule violation id with the fine, so no skip here
      create: async (ctx, input, t) => ({ id: (await ruleViolations.create(ctx, input, t)).id }),
    },
  });
  // module 21 (vendors): statutory certificates of assets (D13)
  setVendorsPorts({
    compliance: {
      upsertForAsset: async (ctx, input, t) => {
        const out = await compliance.upsertFromSource(
          ctx,
          {
            sourceModule: 'vendors',
            sourceType: 'asset',
            sourceId: input.assetId,
            itemType: input.type,
            title: input.title,
            dueDate: input.validUntil,
            reference: input.certificateNo,
          },
          t,
        );
        // null only when the society's plan lacks the compliance calendar; module 21 stores the id as-is
        return { complianceItemId: out.complianceItemId as number };
      },
      closeForAsset: (ctx, input, t) =>
        compliance.closeFromSource(
          ctx,
          { sourceModule: 'vendors', sourceType: 'asset', sourceId: input.assetId },
          t,
        ),
    },
  });
  // module 03 (access control): an ended member stops owning compliance items (BR-23-71, 23.5)
  setAccessPorts({
    documents: {
      onMemberEnded: (societyId, userId, t) => documentsHooks.onMemberEnded(societyId, userId, t),
    },
  });
  // module 22 (governance): notices, minutes and election reports filed in the library (D12); AGM completion
  setGovernancePorts({
    documents: {
      fileFromSource: (ctx, input, t) => {
        const notice = input.sourceType === 'MEETING_NOTICE';
        const members = input.visibility === 'MEMBERS';
        const folderKey = notice
          ? members
            ? 'NOTICES'
            : 'MEETINGS'
          : members
            ? 'MINUTES_GENERAL'
            : 'MINUTES_COMMITTEE';
        return documents.fileFromSource(
          ctx,
          {
            sourceModule: 'governance',
            sourceType: input.sourceType,
            sourceId: input.sourceId,
            folderKey,
            title: input.title,
            category: notice ? 'NOTICE' : 'MINUTES',
            fileId: input.fileId,
          },
          t,
        );
      },
      // the minutes PDF link reads the current version of the filed document (module 22 stores the document id)
      downloadUrl: (documentId, ttlMinutes) => documents.downloadUrl(documentId, ttlMinutes),
    },
    compliance: {
      completeFromSource: (ctx, input, t) => compliance.completeFromSource(ctx, input, t),
    },
  });
}
