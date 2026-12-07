import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ComplianceItem, Document, DocumentFolder, closeDb, sequelize } from '../../../src/models';
import { setNow } from '../../../src/lib/clock';
import { wireDocumentsPorts } from '../../../src/modules/documents/documents.wire';
import { governancePorts, setGovernancePorts } from '../../../src/modules/governance/governance.ports';
import { setVendorsPorts, vendorsPorts } from '../../../src/modules/vendors/vendors.ports';
import { verifyFooter, verifyUrl } from '../../../src/modules/documents/documents.shared';
import {
  docWorld,
  makeComplianceItem,
  makeFile,
  makeOccurrence,
  resetDocuments,
  type DocWorld,
} from '../../helpers/documents';

/**
 * Integration: the module 22 and 21 adapters of `wireDocumentsPorts()` against the real module 23 code (README rule 11, D12, D13).
 * Module 09 (Q1) is proven in `documents.fines.test.ts`, module 19 in `parking.violations.test.ts`, module 03 in
 * `documents.compliance-ports.test.ts`.
 */
afterAll(async () => {
  setGovernancePorts();
  setVendorsPorts();
  await closeDb();
});

let w: DocWorld;
beforeAll(async () => {
  setNow('2026-12-07T04:30:00Z');
  await resetDocuments();
  w = await docWorld('PREMIUM');
  wireDocumentsPorts();
}, 240_000);
beforeEach(() => setNow('2026-12-07T04:30:00Z'));

const folderKeyOf = async (documentId: number) => {
  const d = (await Document.findByPk(documentId))!;
  return { doc: d, systemKey: (await DocumentFolder.findByPk(d.folderId))!.systemKey };
};

describe('module 22 adapter (D12)', () => {
  it('files minutes / notices / election reports in the mapped folder once per source; downloadUrl reads the current version', async () => {
    const file = (name: string) =>
      makeFile(w.sid, { purpose: 'GOVERNANCE_DOCUMENT' as never, name, ownerUserId: null });
    const file1 = file('minutes.pdf');
    const filed = (over: Record<string, unknown>) =>
      governancePorts().documents.fileFromSource(
        w.admin,
        {
          sourceModule: '22',
          sourceType: 'MINUTES',
          sourceId: 9001,
          title: 'Minutes · MTG/2026-27/000001',
          fileId: file1,
          category: 'GOVERNANCE',
          visibility: 'MEMBERS',
          ...over,
        } as never,
        null,
      );
    const a = await filed({});
    expect(a.versionNo).toBe(1);
    expect(await filed({})).toEqual(a); // same source and file: no new version
    const m = await folderKeyOf(a.documentId);
    expect([m.systemKey, m.doc.category, m.doc.sourceModule, m.doc.sourceType]).toEqual([
      'MINUTES_GENERAL',
      'MINUTES',
      'governance',
      'MINUTES',
    ]);
    // the minutes PDF link of module 22 (minutesDownloadUrl)
    const link = await governancePorts().documents.downloadUrl(a.documentId, 10);
    expect(link?.url).toBeTruthy();
    expect(await governancePorts().documents.downloadUrl(987_654_321, 10)).toBeNull();
    // errata: a new file for the same meeting adds version 2
    const v2 = await filed({ fileId: file('minutes-errata.pdf') });
    expect(v2).toEqual({ documentId: a.documentId, versionNo: 2 });

    const committeeNotice = await filed({
      sourceType: 'MEETING_NOTICE',
      sourceId: 9002,
      fileId: file('notice.pdf'),
      visibility: 'COMMITTEE',
    });
    const n = await folderKeyOf(committeeNotice.documentId);
    expect([n.systemKey, n.doc.category]).toEqual(['MEETINGS', 'NOTICE']);
    const generalNotice = await filed({
      sourceType: 'MEETING_NOTICE',
      sourceId: 9003,
      fileId: file('n2.pdf'),
    });
    expect((await folderKeyOf(generalNotice.documentId)).systemKey).toBe('NOTICES');
    const committeeMinutes = await filed({ sourceId: 9004, fileId: file('m2.pdf'), visibility: 'COMMITTEE' });
    expect((await folderKeyOf(committeeMinutes.documentId)).systemKey).toBe('MINUTES_COMMITTEE');
    const report = await filed({ sourceType: 'ELECTION_REPORT', sourceId: 9005, fileId: file('report.pdf') });
    expect((await folderKeyOf(report.documentId)).systemKey).toBe('MINUTES_GENERAL');
  });

  it('AGM completion: null without an AGM item; completes the open occurrence of the AGM item with the minutes as evidence', async () => {
    const complete = (evidenceDocumentId?: number) =>
      sequelize.transaction(t =>
        governancePorts().compliance.completeFromSource(
          w.admin,
          {
            itemType: 'AGM',
            completedOn: '2026-12-07',
            reference: 'MTG/2026-27/000009',
            evidenceDocumentId,
            sourceModule: '22',
          },
          t,
        ),
      );
    await ComplianceItem.destroy({ where: { societyId: w.sid, itemType: 'AGM' }, force: true } as never);
    expect(await complete()).toBeNull();
    const agm = await makeComplianceItem(w.sid, { itemType: 'AGM', anchorDate: '2027-09-30' });
    expect(await complete()).toBeNull(); // no open occurrence yet
    const occ = await makeOccurrence(agm, { dueDate: '2027-09-30' });
    const evidence = await governancePorts().documents.fileFromSource(
      w.admin,
      {
        sourceModule: '22',
        sourceType: 'MINUTES',
        sourceId: 9010,
        title: 'AGM minutes',
        fileId: makeFile(w.sid, { purpose: 'GOVERNANCE_DOCUMENT' as never }),
        category: 'GOVERNANCE',
        visibility: 'MEMBERS',
      },
      null,
    );
    const out = await complete(evidence.documentId);
    expect(out).toEqual({ occurrenceId: occ.id });
    expect(await complete(evidence.documentId)).toEqual(out); // idempotent
  });
});

describe('module 21 adapter (D13)', () => {
  it('upsertForAsset creates or updates one SOURCE item per asset; closeForAsset closes it', async () => {
    const upsert = (validUntil: string) =>
      sequelize.transaction(t =>
        vendorsPorts().compliance.upsertForAsset(
          w.admin,
          {
            assetId: 4242,
            assetCode: 'LIFT-001',
            type: 'LIFT_LICENCE',
            title: 'Lift licence LIFT-001',
            validUntil,
            certificateNo: 'LL-1',
            authority: null,
          },
          t,
        ),
      );
    const a = await upsert('2027-06-30');
    expect(a.complianceItemId).toBeTruthy();
    expect(await upsert('2028-06-30')).toEqual(a);
    const item = (await ComplianceItem.findByPk(a.complianceItemId))!;
    expect([item.itemType, item.sourceModule, item.sourceType, Number(item.sourceId)]).toEqual([
      'LIFT_LICENCE',
      'vendors',
      'asset',
      4242,
    ]);
    await sequelize.transaction(t =>
      vendorsPorts().compliance.closeForAsset(
        w.admin,
        { assetId: 4242, complianceItemId: a.complianceItemId, reason: 'Asset disposed' },
        t,
      ),
    );
    expect((await ComplianceItem.findByPk(a.complianceItemId))!.status).toBe('CLOSED');
  });
});

describe('BR-23-24 verification link follows the environment (no hard-coded host)', () => {
  it('RESIDENT_APP_URL wins; else the resident origin of APP_ORIGINS; read at call time', () => {
    const saved = process.env.RESIDENT_APP_URL;
    try {
      delete process.env.RESIDENT_APP_URL;
      expect(verifyUrl('AbCdEfGh12345678')).toBe('https://my.societyapp.in/verify/AbCdEfGh12345678');
      expect(verifyFooter()).toBe('Verify at my.societyapp.in/verify');
      process.env.RESIDENT_APP_URL = 'https://resident.example.org/';
      expect(verifyUrl('AbCdEfGh12345678')).toBe('https://resident.example.org/verify/AbCdEfGh12345678');
      expect(verifyFooter()).toBe('Verify at resident.example.org/verify');
    } finally {
      if (saved === undefined) delete process.env.RESIDENT_APP_URL;
      else process.env.RESIDENT_APP_URL = saved;
    }
  });
});
