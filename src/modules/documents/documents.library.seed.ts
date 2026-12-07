import { Op } from 'sequelize';
import { Document, DocumentFolder, Society } from '../../models';
import { FILE_PURPOSE, type DocumentCategory, type SystemFolderKey } from './documents.constants';
import { documentsPorts } from './documents.ports';
import { docTx, societyCtx } from './documents.shared';
import { ensureSystemFolders, insertDocument } from './documents.library.source';

/**
 * Part 23.1 demo seed (section 16, README 6): system folders (7.15) for every society, and 6 demo documents for Sky Heights (bye-laws,
 * insurance with validity, audit report FY 2025-26, AMC, notice, minutes). Idempotent: a document is skipped when its folder already holds
 * the title. Files are server-made placeholders (module 01 store).
 */
interface DemoDoc {
  folderKey: SystemFolderKey;
  title: string;
  category: DocumentCategory;
  financialYear?: string;
  validFrom?: string;
  validUntil?: string;
  documentNo?: string;
  tags: string[];
  fileName: string;
}
export const DEMO_DOCUMENTS: readonly DemoDoc[] = [
  {
    folderKey: 'BYLAWS',
    title: 'Registered bye-laws (amended 2024)',
    category: 'BYLAWS',
    tags: ['bye-laws'],
    fileName: 'bye-laws-2024.pdf',
  },
  {
    folderKey: 'INSURANCE',
    title: 'Building insurance policy 2026-27',
    category: 'INSURANCE',
    financialYear: '2026-27',
    validFrom: '2026-04-01',
    validUntil: '2027-03-31',
    documentNo: 'POL-8841',
    tags: ['insurance', 'fire'],
    fileName: 'insurance-2026-27.pdf',
  },
  {
    folderKey: 'AUDIT_REPORTS',
    title: 'Statutory audit report FY 2025-26',
    category: 'AUDIT_REPORT',
    financialYear: '2025-26',
    tags: ['audit'],
    fileName: 'audit-report-2025-26.pdf',
  },
  {
    folderKey: 'CONTRACTS',
    title: 'Lift AMC agreement 2026',
    category: 'AMC',
    validFrom: '2026-01-01',
    validUntil: '2026-12-31',
    tags: ['lift', 'amc'],
    fileName: 'lift-amc-2026.pdf',
  },
  {
    folderKey: 'NOTICES',
    title: 'Water tank cleaning notice',
    category: 'NOTICE',
    tags: ['water'],
    fileName: 'water-tank-notice.pdf',
  },
  {
    folderKey: 'MINUTES_GENERAL',
    title: 'AGM minutes 2026',
    category: 'MINUTES',
    tags: ['agm'],
    fileName: 'agm-minutes-2026.pdf',
  },
];

export async function seedLibraryFor(
  allSocietyIds: number[],
  demoSocietyId: number | null,
): Promise<{ created: string[]; skipped: string[] }> {
  const created: string[] = [];
  const skipped: string[] = [];
  for (const sid of allSocietyIds) {
    const n = await ensureSystemFolders(sid);
    if (n) created.push(`society ${sid}: ${n} system folders`);
  }
  if (!demoSocietyId) return { created, skipped };
  const ctx = await societyCtx(demoSocietyId, 'documents-seed');
  for (const d of DEMO_DOCUMENTS) {
    const folder = await DocumentFolder.findOne({
      where: { societyId: demoSocietyId, systemKey: d.folderKey },
    });
    if (!folder) {
      skipped.push(`${d.title}: folder ${d.folderKey} missing`);
      continue;
    }
    if (
      await Document.findOne({ where: { societyId: demoSocietyId, folderId: folder.id, title: d.title } })
    ) {
      skipped.push(`${d.title}: exists`);
      continue;
    }
    const file = await documentsPorts().files.storeSystemFile({
      societyId: demoSocietyId,
      purpose: FILE_PURPOSE.document,
      name: d.fileName,
      content: Buffer.from(`%PDF-1.4\n% ${d.title}\n%%EOF\n`),
      contentType: 'application/pdf',
      ownerUserId: null,
    });
    await docTx(t =>
      insertDocument(
        ctx,
        {
          folderId: folder.id,
          title: d.title,
          category: d.category,
          financialYear: d.financialYear ?? null,
          validFrom: d.validFrom ?? null,
          validUntil: d.validUntil ?? null,
          documentNo: d.documentNo ?? null,
          tags: d.tags,
          fileId: file.fileId,
        },
        t,
        { link: false },
      ),
    );
    created.push(d.title);
  }
  return { created, skipped };
}

export async function allSocietyIds(): Promise<number[]> {
  return (
    await Society.findAll({
      attributes: ['id'],
      where: { status: { [Op.ne]: 'CLOSED' } },
      order: [['id', 'ASC']],
    })
  ).map(s => Number(s.id));
}
