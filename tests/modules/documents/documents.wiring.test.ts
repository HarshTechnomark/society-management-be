import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { QueryTypes } from 'sequelize';
import {
  closeDb,
  DocumentVersion,
  MemberRegisterEntry,
  sequelize,
  ShareCertificate,
} from '../../../src/models';
import { listRoutes } from '../../../src/modules/access-control/access-control.registry';
import { getHandlers } from '../../../src/modules/approvals/approvals.registry';
import { codeDefinitions } from '../../../src/modules/communication/communication.public';
import { exportProviders } from '../../../src/modules/societies/societies.exports';
import { purgeHandlerList, retentionHandlerList } from '../../../src/modules/societies/societies.purge';
import { APPROVAL_TYPE, JOBS, NOTIFY } from '../../../src/modules/documents/documents.constants';
import {
  folderVisibleTo,
  isFinancialYear,
  maskHolderName,
  maskMobile,
  newVerifyCode,
  retainUntilOf,
} from '../../../src/modules/documents/documents.calc';
import { DOCUMENTS_TABLES, exportRow } from '../../../src/modules/documents/documents.exports';
import { jobMayRun, runDocumentsJob, setJobSlot } from '../../../src/modules/documents/documents.jobs';
import { purgeDocuments } from '../../../src/modules/documents/documents.purge';
import { documentsSettings } from '../../../src/modules/documents/documents.shared';
import { app, call } from '../../helpers/auth';
import {
  docWorld,
  makeCertificateRequest,
  makeComplianceItem,
  makeDocument,
  makeDocumentJob,
  makeFolder,
  makeMemberEntry,
  makeNomination,
  makeOccurrence,
  makeRule,
  makeShareCertificate,
  makeViolation,
  resetDocuments,
  type DocWorld,
} from '../../helpers/documents';

afterAll(closeDb);

const dbError = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    const err = e as { name: string; original?: { code?: string }; parent?: { code?: string } };
    return err.original?.code ?? err.parent?.code ?? err.name;
  }
  return 'OK';
};
const PREFIXES = [
  '/document-folders',
  '/documents',
  '/certificate-types',
  '/certificate-requests',
  '/public/certificates',
  '/registers',
  '/share-certificates',
  '/rules',
  '/rule-violations',
  '/compliance',
  '/me/society-documents',
  '/me/certificate-types',
  '/me/certificate-requests',
  '/me/membership',
  '/me/rule-book',
  '/me/violations',
];
const ours = (p: string) => PREFIXES.some(x => p === x || p.startsWith(`${x}/`));
const IDEM = { 'Idempotency-Key': '00000000-0000-4000-8000-000000000023' };

describe('module 23 foundation wiring', () => {
  let w: DocWorld;
  beforeAll(async () => {
    await resetDocuments();
    w = await docWorld('PREMIUM');
  }, 180_000);

  it('section 7: the twelve tables, their CHECKs and generated columns exist; the cross FKs are in place', async () => {
    const rows = await sequelize.query<{ t: string }>(
      'SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?)',
      { replacements: [[...DOCUMENTS_TABLES]], type: QueryTypes.SELECT },
    );
    expect(rows.map(r => r.t).sort()).toEqual([...DOCUMENTS_TABLES].sort());
    const checks = await sequelize.query<{ n: number }>(
      "SELECT COUNT(*) AS n FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND CONSTRAINT_TYPE = 'CHECK' AND TABLE_NAME IN (?)",
      { replacements: [[...DOCUMENTS_TABLES]], type: QueryTypes.SELECT },
    );
    expect(Number(checks[0]!.n)).toBeGreaterThan(100);
    const gen = await sequelize.query<{ c: string }>(
      "SELECT CONCAT(TABLE_NAME, '.', COLUMN_NAME) AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND EXTRA LIKE '%GENERATED%' AND TABLE_NAME IN (?)",
      { replacements: [[...DOCUMENTS_TABLES]], type: QueryTypes.SELECT },
    );
    expect(gen.map(g => g.c).sort()).toEqual(
      [
        'certificate_requests.openKey',
        'document_folders.activeKey',
        'document_folders.parentKey',
        'document_jobs.runningPackKey',
        'member_register_entries.activeKey',
        'member_register_entries.activeOrdinaryKey',
        'share_certificates.liveKey',
        'share_certificates.pendingDuplicateKey',
        'society_rules.draftKey',
        'society_rules.publishedKey',
      ].sort(),
    );
    const fks = await sequelize.query<{ n: string }>(
      "SELECT CONSTRAINT_NAME AS n FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND CONSTRAINT_TYPE = 'FOREIGN KEY' AND CONSTRAINT_NAME IN ('fk_documents_current','fk_mre_cert','fk_pv_rule_violation','fk_assets_compliance_item')",
      { type: QueryTypes.SELECT },
    );
    // the two cross-module FKs are added only when no orphan stub id existed (README D4); a fresh test DB always has them
    expect(fks.map(f => f.n).sort()).toEqual([
      'fk_assets_compliance_item',
      'fk_documents_current',
      'fk_mre_cert',
      'fk_pv_rule_violation',
    ]);
  });

  it('factories insert valid rows; CHECKs, unique keys and the append-only version hold', async () => {
    const root = await makeFolder(w.sid, { accessMode: 'ALL_MEMBERS' });
    const child = await makeFolder(w.sid, { parent: root, name: 'Insurance' });
    expect(await dbError(makeFolder(w.sid, { parent: root, name: 'Insurance' }))).toBe('ER_DUP_ENTRY'); // uq_df_name
    expect(await dbError(makeFolder(w.sid, { name: 'Bad/Name' }))).toBe('ER_CHECK_CONSTRAINT_VIOLATED'); // ck_df_name
    const doc = await makeDocument(child, { category: 'INSURANCE', versions: 2 });
    expect(doc.versionCount).toBe(2);
    const v1 = await DocumentVersion.findOne({ where: { documentId: doc.id, versionNo: 1 } });
    await expect(v1!.update({ changeNote: 'edited' })).rejects.toThrow(); // append-only (BR-23-6)
    await expect(v1!.destroy()).rejects.toThrow();
    const [o1, o2] = w.owners;
    const e1 = await makeMemberEntry(w.sid, o1!.unitId, o1!.residentId, { registerNo: 501 });
    // uq_mre_one_ordinary: one ACTIVE ORDINARY per unit (BR-23-32)
    expect(await dbError(makeMemberEntry(w.sid, o1!.unitId, o2!.residentId, { registerNo: 502 }))).toBe(
      'ER_DUP_ENTRY',
    );
    expect(await dbError(MemberRegisterEntry.update({ sharesHeld: 4 }, { where: { id: e1.id } }))).toBe(
      'ER_CHECK_CONSTRAINT_VIOLATED',
    ); // ck_mre_shares
    const sc = await makeShareCertificate(e1, { status: 'ISSUED' });
    expect(await dbError(makeShareCertificate(e1, { status: 'DRAFT', from: 6 }))).toBe('ER_DUP_ENTRY'); // uq_sc_live_unit
    expect(await dbError(ShareCertificate.update({ shareNoTo: 9 }, { where: { id: sc.id } }))).toBe(
      'ER_CHECK_CONSTRAINT_VIOLATED',
    ); // ck_sc_range
    await makeNomination(e1, { nominees: 2 });
    const rule = await makeRule(w.sid, { ruleKey: 'NOISE' });
    expect(await dbError(makeRule(w.sid, { ruleKey: 'NOISE', versionNo: 2 }))).toBe('ER_DUP_ENTRY'); // uq_rules_published
    await makeViolation(rule, o1!.unitId, { status: 'FINED' });
    const item = await makeComplianceItem(w.sid);
    await makeOccurrence(item);
    expect(await dbError(makeOccurrence(item))).toBe('ER_DUP_ENTRY'); // uq_co_item_due
    await makeCertificateRequest(w.sid, o2!.unitId, o2!.residentId, { status: 'ISSUED' });
    // uq_cr_open: one open request per unit and type (BR-23-28)
    await makeCertificateRequest(w.sid, o2!.unitId, o2!.residentId, { status: 'PENDING_APPROVAL' });
    expect(
      await dbError(makeCertificateRequest(w.sid, o2!.unitId, o2!.residentId, { status: 'AWAITING_FEE' })),
    ).toBe('ER_DUP_ENTRY');
    // README D17: an APPROVED share duplicate request carries no number of its own
    await makeCertificateRequest(w.sid, o1!.unitId, o1!.residentId, {
      certificateType: 'SHARE_DUPLICATE',
      status: 'APPROVED',
    });
    await makeDocumentJob(w.sid, { kind: 'HANDOVER_PACK' });
    expect(await dbError(makeDocumentJob(w.sid, { kind: 'AUDIT_PACK' }))).toBe('ER_DUP_ENTRY'); // uq_dj_running_pack
  });

  it('pure helpers: retention dates, financial years, masking, verification codes, folder visibility', () => {
    expect(retainUntilOf({ category: 'FINANCIAL', financialYear: '2025-26', createdOn: '2026-12-07' })).toBe(
      '2034-03-31',
    );
    expect(retainUntilOf({ category: 'INSURANCE', validUntil: '2027-03-31', createdOn: '2026-12-07' })).toBe(
      '2035-03-31',
    );
    expect(retainUntilOf({ category: 'NOTICE', createdOn: '2028-02-29' })).toBe('2031-02-28');
    expect(retainUntilOf({ category: 'BYLAWS', createdOn: '2026-12-07' })).toBeNull();
    expect([isFinancialYear('2025-26'), isFinancialYear('2099-00'), isFinancialYear('2025-27')]).toEqual([
      true,
      true,
      false,
    ]);
    expect(maskHolderName('Ramesh  Kumar Shah')).toBe('R*** K*** S***');
    expect(maskMobile('9876543210')).toBe('******3210');
    expect(newVerifyCode()).toMatch(/^[A-Za-z0-9]{16}$/);
    const staff = (roleKey: string) => ({ viewerClass: 'STAFF' as const, roleKey, isOwner: false });
    const resident = (isOwner: boolean) => ({ viewerClass: 'RESIDENT' as const, roleKey: null, isOwner });
    const roles = { accessMode: 'ROLES' as const, roleKeys: ['treasurer'] };
    expect(folderVisibleTo(roles, staff('treasurer'))).toBe(true);
    expect(folderVisibleTo(roles, staff('auditor'))).toBe(false);
    expect(folderVisibleTo(roles, staff('secretary'))).toBe(true); // nobody can lock the Secretary out
    expect(folderVisibleTo({ accessMode: 'COMMITTEE_ONLY', roleKeys: null }, resident(true))).toBe(false);
    expect(folderVisibleTo({ accessMode: 'OWNERS_ONLY', roleKeys: null }, resident(false))).toBe(false);
    expect(folderVisibleTo({ accessMode: 'ALL_MEMBERS', roleKeys: null }, resident(false))).toBe(true);
  });

  it('section 9 / 10: templates, approval types, export provider, purge and retention handlers, settings are registered', async () => {
    const defs = new Map(codeDefinitions().map(d => [d.key, d]));
    expect(Object.values(NOTIFY)).toHaveLength(30);
    for (const key of Object.values(NOTIFY)) {
      expect(defs.get(key), key).toBeTruthy();
      expect(defs.get(key)!.category, key).toBe('GOVERNANCE');
      expect(defs.get(key)!.deepLink, key).toBe('{{link}}');
      expect(Object.keys(defs.get(key)!.text).sort(), key).toEqual(['en-IN', 'hi-IN']);
    }
    expect(defs.get(NOTIFY.fineLevied)!.deliveryClass).toBe('TRANSACTIONAL');
    expect(defs.get(NOTIFY.complianceOverdue)!.defaultChannels).toEqual(['IN_APP', 'EMAIL', 'SMS']);
    expect(exportProviders().find(p => p.module === 'documents')?.tables).toHaveLength(12);
    expect(purgeHandlerList().find(h => h.module === 'documents')?.order).toBe(170);
    expect(retentionHandlerList().some(h => h.module === 'documents')).toBe(true);
    for (const type of Object.values(APPROVAL_TYPE)) expect(getHandlers(type), type).toBeTruthy();
    const req = await makeCertificateRequest(w.sid, w.owners[2]!.unitId, w.owners[2]!.residentId, {
      certificateType: 'MEMBERSHIP',
    });
    const d = await getHandlers(APPROVAL_TYPE.certificate)!.describe({
      entityId: req.id,
      societyId: w.sid,
      payload: {},
    } as never);
    expect(d.facts[0]!.value).toBe('Membership Certificate');
    expect(d.link).toBe(`/documents/certificates/${req.id}`);
    // decisions are part seams: 23.2 filled the certificate seam (no 501 any more; behaviour in documents.certificate-approval.test.ts)
    const err = await sequelize
      .transaction(t =>
        getHandlers(APPROVAL_TYPE.certificate)!.onApproved(
          {} as never,
          { entityId: req.id, societyId: w.sid } as never,
          t,
        ),
      )
      .catch((e: { status?: number }) => e);
    expect(err?.status).not.toBe(501);
    const s = await documentsSettings(w.sid);
    for (const [k, val] of Object.entries(s)) expect(val, k).not.toBeUndefined();
    expect(s.expiryReminderDays).toEqual([60, 30, 7]);
    expect(s.certificatesConfig.NO_DUES.duesPolicy).toBe('REQUIRE_CLEAR');
    expect(
      exportRow('share_certificates', { id: 1, liveKey: 3, pendingDuplicateKey: null, unitId: 3 }),
    ).toEqual({
      id: 1,
      unitId: 3,
    });
  });

  it('settings: escalation to the Chairman must come after the Secretary (D14 cross-key rule)', async () => {
    const bad = await w.c('patch', '/society/settings', {
      changes: [
        { key: 'compliance.escalateSecretaryDays', value: 10, version: 0 },
        { key: 'compliance.escalateChairmanDays', value: 5, version: 0 },
      ],
    });
    expect([bad.status, bad.body.code]).toEqual([422, 'VALIDATION_FAILED']);
  });

  it('jobs: queue `documents` gates on plan and society state; slots receive the society', async () => {
    expect(Object.values(JOBS)).toHaveLength(11);
    expect(await jobMayRun(w.sid, JOBS.complianceGenerate)).toBe(true);
    await sequelize.query(
      "UPDATE societies SET status = 'SUSPENDED', suspensionCause = 'MANUAL' WHERE id = :id",
      {
        replacements: { id: w.sid },
      },
    );
    try {
      expect(await jobMayRun(w.sid, JOBS.complianceGenerate)).toBe(false);
    } finally {
      await sequelize.query("UPDATE societies SET status = 'ACTIVE', suspensionCause = NULL WHERE id = :id", {
        replacements: { id: w.sid },
      });
    }
    const seen: number[] = [];
    setJobSlot(JOBS.buildPack, async sid => void seen.push(sid));
    await runDocumentsJob(JOBS.buildPack, { societyId: w.sid });
    expect(seen).toEqual([w.sid]);
  });

  it('routes: 104 module 23 routes with the full chain; Idem, step-up and support rules of 8.1 / 13', async () => {
    const routes = listRoutes(app).filter(r => ours(r.path));
    expect(routes.length).toBe(104);
    for (const r of routes) {
      const id = `${r.method} ${r.path}`;
      if (r.path === '/public/certificates/:code/verify') {
        expect(r.kind, id).toBe('public');
        continue;
      }
      expect(r.kind, id).toBe('society');
      expect(r.permissions.length, id).toBeGreaterThan(0);
      expect(r.features.length, id).toBeGreaterThan(0);
      expect(r.allowWhenSuspended, id).toBe(false);
      if (
        r.path.endsWith('/download-url') ||
        r.path.startsWith('/registers') ||
        r.path.startsWith('/share-certificates')
      )
        expect(r.noSupportAccess, id).toBe(true);
    }
    const find = (m: string, p: string) => routes.find(r => r.method === m && r.path === p)!;
    for (const p of [
      '/document-folders',
      '/documents',
      '/documents/:id/versions',
      '/documents/packs',
      '/certificate-requests',
      '/certificate-requests/bulk',
      '/me/certificate-requests',
      '/registers/members',
      '/registers/members/:id/nominations',
      '/registers/exports',
      '/share-certificates',
      '/share-certificates/:id/duplicate',
      '/rules',
      '/rule-violations',
      '/rule-violations/:id/decision',
      '/compliance/items',
      '/compliance/occurrences/:id/complete',
    ])
      expect(find('POST', p).idempotent, p).toBe(true);
    for (const [m, p] of [
      ['POST', '/document-folders/:id/legal-hold'],
      ['DELETE', '/document-folders/:id/legal-hold'],
      ['POST', '/documents/:id/legal-hold'],
      ['DELETE', '/documents/:id/legal-hold'],
      ['POST', '/certificate-requests/:id/revoke'],
      ['POST', '/registers/members/:id/cease'],
      ['POST', '/registers/members/import'],
      ['POST', '/registers/exports'],
      ['POST', '/rule-violations/:id/decision'],
      ['POST', '/rule-violations/:id/appeal-decision'],
    ])
      expect(find(m!, p!).stepUp, p).toBe(true);
    // the foundation answers 501 until the part fills the service
    // every part is built: the stubs are gone and each surface answers
    for (const p of [
      '/documents',
      '/certificate-requests',
      '/registers/members',
      '/rules',
      '/compliance/items',
    ])
      expect([p, (await w.c('get', p)).status]).toEqual([p, 200]);
    const mine = await w.owners[0]!.c('get', '/me/society-documents');
    expect(mine.status).toBe(200);
    // literal sub-paths are not swallowed by `:id`
    const storage = await w.c('get', '/documents/storage');
    expect([storage.status, typeof storage.body.data.usedBytes]).toEqual([200, 'number']);
    // validation runs before the stub: an unknown body key is 400
    const bad = await w.c('post', '/rules', { ruleKey: 'NOISE', extra: 1 }, { headers: IDEM });
    expect([bad.status, bad.body.code]).toEqual([400, 'VALIDATION_FAILED']);
  });

  it('the public verification page needs no session (23.2: an unknown code is 404 CERTIFICATE_NOT_FOUND)', async () => {
    const res = await fetchPublic('/public/certificates/ABCDEFGH12345678/verify');
    expect([res.status, res.body.code]).toEqual([404, 'CERTIFICATE_NOT_FOUND']);
  });

  it('permissions: residents and members without the key are refused (403)', async () => {
    for (const p of [
      '/documents',
      '/registers/members',
      '/rule-violations',
      '/compliance/items',
      '/certificate-requests',
    ]) {
      const res = await w.owners[0]!.c('get', p);
      expect([p, res.status, res.body.code]).toEqual([p, 403, 'PERMISSION_DENIED']);
    }
    const admin = await w.treasurer.c('get', '/me/membership');
    expect(admin.status).toBe(403); // a member without a resident link has no resident.documents.view
  });

  it('section 13.4 purge: non-statutory rows go, the three statutory registers stay (BR-23-73)', async () => {
    const p = await docWorld('PREMIUM');
    const root = await makeFolder(p.sid);
    const sub = await makeFolder(p.sid, { parent: root });
    const deep = await makeFolder(p.sid, { parent: sub });
    await makeDocument(deep, { versions: 2 });
    const o = p.owners[0]!;
    const e = await makeMemberEntry(p.sid, o.unitId, o.residentId);
    const sc = await makeShareCertificate(e);
    await e.update({ shareCertificateId: sc.id } as never);
    await makeNomination(e);
    const rule = await makeRule(p.sid);
    await makeViolation(rule, o.unitId);
    const item = await makeComplianceItem(p.sid);
    await makeOccurrence(item);
    await makeCertificateRequest(p.sid, o.unitId, o.residentId, {
      certificateType: 'MEMBERSHIP',
      status: 'ISSUED',
    });
    await makeDocumentJob(p.sid);
    const out = await purgeDocuments(p.sid);
    expect(out.deleted).toBeGreaterThanOrEqual(11);
    const count = async (t: string) =>
      Number(
        (
          await sequelize.query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t} WHERE societyId = :s`, {
            replacements: { s: p.sid },
            type: QueryTypes.SELECT,
          })
        )[0]!.n,
      );
    for (const t of DOCUMENTS_TABLES) {
      const kept = ['member_register_entries', 'share_certificates', 'nominations'].includes(t);
      expect([t, (await count(t)) > 0]).toEqual([t, kept]);
    }
  });
});

describe('module 23 plan gates', () => {
  beforeAll(async () => {
    await resetDocuments();
  }, 180_000);

  it('STARTER: library, certificates, registers and rules are in the plan; compliance, bulk and packs are 402', async () => {
    const s = await docWorld('STARTER');
    for (const p of ['/compliance/items', '/compliance/templates', '/documents/expiring']) {
      const res = await s.c('get', p);
      expect([p, res.status, res.body.code]).toEqual([p, 402, 'FEATURE_NOT_IN_PLAN']);
    }
    for (const p of ['/documents', '/certificate-requests', '/registers/members', '/rules'])
      expect([p, (await s.c('get', p)).status]).toEqual([p, 200]); // built parts
    for (const p of [] as string[]) {
      const res = await s.c('get', p);
      expect([p, res.status, res.body.code]).toEqual([p, 501, 'NOT_IMPLEMENTED']);
    }
    expect((await s.c('get', '/rules')).status).toBe(200); // 23.4 built: rule book is Starter
    const bulk = await s.c(
      'post',
      '/certificate-requests/bulk',
      { certificateType: 'NO_DUES', unitIds: [s.owners[0]!.unitId] },
      { headers: IDEM },
    );
    expect([bulk.status, bulk.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
    const pack = await s.c('post', '/documents/packs', { kind: 'HANDOVER' }, { headers: IDEM });
    expect([pack.status, pack.body.code]).toEqual([402, 'FEATURE_NOT_IN_PLAN']);
  });
});

/** An anonymous GET (no session cookie): the public route list lets it through. */
async function fetchPublic(path: string): Promise<{ status: number; body: any }> {
  const res = await call('get', path);
  return { status: res.status, body: res.body };
}
