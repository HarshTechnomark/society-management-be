import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditLog, closeDb, DocumentFolder, sequelize } from '../../../src/models';
import { computeAccess } from '../../../src/modules/access-control/access-control.access';
import { SYSTEM_FOLDERS } from '../../../src/modules/documents/documents.constants';
import { ensureSeeded } from '../../../src/modules/documents/documents.seed';
import { idem, memberUser, as, login } from '../../helpers/access';
import { docWorld, makeDocument, makeFolder, resetDocuments, type DocWorld } from '../../helpers/documents';

afterAll(closeDb);

const audits = (action: string, entityId?: number) =>
  AuditLog.count({ where: { action, ...(entityId ? { entityId: String(entityId) } : {}) } });
/** Step-up window passed: shift the session's authTime in the DB (the 15-minute access token stays valid). */
const staleAuth = (userId: number) =>
  sequelize.query("UPDATE sessions SET authTime = '2026-12-07 04:00:00.000' WHERE userId = :userId", {
    replacements: { userId },
  });
const freshAuth = (userId: number) =>
  sequelize.query("UPDATE sessions SET authTime = '2026-12-07 04:29:00.000' WHERE userId = :userId", {
    replacements: { userId },
  });
type Node = { id: number; name: string; systemKey: string | null; children: Node[]; [k: string]: unknown };
const flat = (nodes: Node[]): Node[] => nodes.flatMap(n => [n, ...flat(n.children)]);

describe('module 23 part 23.1: folders (8.3, BR-23-1..3, BR-23-11)', () => {
  let w: DocWorld;
  let other: DocWorld;
  beforeAll(async () => {
    await resetDocuments();
    w = await docWorld();
    other = await docWorld();
  }, 300_000);

  it('7.15 / BR-23-74: the tree seeds the 12 system folders once, nested, with counts and canManage (D16)', async () => {
    const r = await w.c('get', '/document-folders');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const all = flat(r.body.data);
    expect(
      all
        .filter(f => f.systemKey)
        .map(f => f.systemKey)
        .sort(),
    ).toEqual(SYSTEM_FOLDERS.map(f => f.systemKey).sort());
    const meetings = r.body.data.find((n: Node) => n.systemKey === 'MEETINGS');
    expect(meetings.children.map((c: Node) => c.systemKey).sort()).toEqual([
      'MINUTES_COMMITTEE',
      'MINUTES_GENERAL',
    ]);
    expect(meetings).toMatchObject({
      depth: 1,
      parentId: null,
      accessMode: 'COMMITTEE_ONLY',
      canManage: true,
      documentCount: 0,
      legalHold: false,
      version: 1,
    });
    const contracts = all.find(f => f.systemKey === 'CONTRACTS')!;
    expect(contracts).toMatchObject({
      accessMode: 'ROLES',
      roleKeys: ['chairman', 'secretary', 'treasurer', 'facility_manager'],
    });
    // idempotent: a second ensure creates nothing
    expect(await ensureSeeded(w.sid)).toContain('folders');
    expect(await DocumentFolder.count({ where: { societyId: w.sid } })).toBe(12);
    // a document counts in its folder (ACTIVE only)
    const bylaws = (await DocumentFolder.findOne({ where: { societyId: w.sid, systemKey: 'BYLAWS' } }))!;
    await makeDocument(bylaws);
    await makeDocument(bylaws, { status: 'ARCHIVED' });
    const again = flat((await w.c('get', '/document-folders')).body.data);
    expect(again.find(f => f.systemKey === 'BYLAWS')!.documentCount).toBe(1);
  });

  it('BR-23-2: committee member and auditor see COMMITTEE_ONLY but not a ROLES folder without their role; treasurer sees CONTRACTS; canManage needs edit', async () => {
    const seen = async (c: DocWorld['c']) =>
      flat((await c('get', '/document-folders')).body.data).map(f => f.systemKey ?? f.name);
    const committee = await seen(w.committee.c);
    expect(committee).toContain('FINANCE');
    expect(committee).not.toContain('CONTRACTS');
    expect(await seen(w.auditor.c)).not.toContain('CONTRACTS');
    const treasurer = (await w.treasurer.c('get', '/document-folders')).body.data as Node[];
    const c = flat(treasurer).find(f => f.systemKey === 'CONTRACTS')!;
    expect(c).toBeTruthy();
    expect(c.canManage).toBe(false); // treasurer has view + create, not edit
    // a hidden folder answers 404 FOLDER_NOT_FOUND
    const hidden = (await DocumentFolder.findOne({ where: { societyId: w.sid, systemKey: 'CONTRACTS' } }))!;
    const p = await w.committee.c(
      'post',
      '/document-folders',
      { parentId: hidden.id, name: 'Lift' },
      { headers: idem() },
    );
    expect(p.status).toBe(403); // committee has no edit
    const sec = await w.secretary.c('get', '/document-folders');
    expect(flat(sec.body.data).every(f => f.canManage)).toBe(true); // Chairman / Secretary manage everything
  });

  it('BR-23-1 / T23-03: depth 5 → 422, duplicate sibling (any case) → 409, moving under itself or a child → 422 FOLDER_CYCLE', async () => {
    let parentId: number | null = null;
    const ids: number[] = [];
    for (let i = 1; i <= 4; i++) {
      const r = await w.c('post', '/document-folders', { parentId, name: `Level ${i}` }, { headers: idem() });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(r.body.data).toMatchObject({ depth: i, children: [], documentCount: 0, systemKey: null });
      parentId = r.body.data.id;
      ids.push(parentId!);
    }
    const deep = await w.c('post', '/document-folders', { parentId, name: 'Level 5' }, { headers: idem() });
    expect([deep.status, deep.body.code]).toEqual([422, 'FOLDER_DEPTH_EXCEEDED']);
    const dup = await w.c(
      'post',
      '/document-folders',
      { parentId: ids[0], name: 'LEVEL 2' },
      { headers: idem() },
    );
    expect([dup.status, dup.body.code]).toEqual([409, 'FOLDER_NAME_EXISTS']);
    const slash = await w.c('post', '/document-folders', { name: 'a/b' }, { headers: idem() });
    expect([slash.status, slash.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    const self = await w.c('patch', `/document-folders/${ids[0]}`, { version: 1, parentId: ids[0] });
    expect([self.status, self.body.code]).toEqual([422, 'FOLDER_CYCLE']);
    const under = await w.c('patch', `/document-folders/${ids[0]}`, { version: 1, parentId: ids[2] });
    expect([under.status, under.body.code]).toEqual([422, 'FOLDER_CYCLE']);
    // moving level 2 (with 3 and 4 below) under a depth-2 folder would make depth 5
    const side = await w.c('post', '/document-folders', { name: 'Side' }, { headers: idem() });
    const side2 = await w.c(
      'post',
      '/document-folders',
      { parentId: side.body.data.id, name: 'Side 2' },
      { headers: idem() },
    );
    const tooDeep = await w.c('patch', `/document-folders/${ids[1]}`, {
      version: 1,
      parentId: side2.body.data.id,
    });
    expect([tooDeep.status, tooDeep.body.code]).toEqual([422, 'FOLDER_DEPTH_EXCEEDED']);
    // moving level 2 to the root shifts its subtree up
    const moved = await w.c('patch', `/document-folders/${ids[1]}`, { version: 1, parentId: null });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(moved.body.data).toMatchObject({ depth: 1, parentId: null, version: 2 });
    expect((await DocumentFolder.findByPk(ids[3]))!.depth).toBe(3);
    // stale version
    const stale = await w.c('patch', `/document-folders/${ids[1]}`, { version: 1, name: 'Renamed' });
    expect([stale.status, stale.body.code]).toEqual([409, 'STALE_VERSION']);
    expect(await audits('documents.folder.created')).toBeGreaterThanOrEqual(6);
    expect(await audits('documents.folder.updated', ids[1])).toBe(1);
  });

  it('BR-23-3: a subfolder copies its parent access; parent changes do not reach children; ROLES keys must be roles of the society', async () => {
    const parent = await w.c(
      'post',
      '/document-folders',
      { name: 'Staff files', accessMode: 'ROLES', roleKeys: ['treasurer'] },
      { headers: idem() },
    );
    expect(parent.status, JSON.stringify(parent.body)).toBe(201);
    const child = await w.c(
      'post',
      '/document-folders',
      { parentId: parent.body.data.id, name: 'Payslips' },
      { headers: idem() },
    );
    expect(child.body.data).toMatchObject({ accessMode: 'ROLES', roleKeys: ['treasurer'], depth: 2 });
    const changed = await w.c('patch', `/document-folders/${parent.body.data.id}`, {
      version: 1,
      accessMode: 'ALL_MEMBERS',
    });
    expect(changed.body.data).toMatchObject({ accessMode: 'ALL_MEMBERS', roleKeys: null });
    expect((await DocumentFolder.findByPk(child.body.data.id))!.accessMode).toBe('ROLES');
    const bad = await w.c(
      'post',
      '/document-folders',
      { name: 'Ghosts', accessMode: 'ROLES', roleKeys: ['astronaut'] },
      { headers: idem() },
    );
    expect([bad.status, bad.body.code]).toEqual([422, 'FOLDER_ROLES_INVALID']);
    const noKeys = await w.c(
      'post',
      '/document-folders',
      { name: 'Ghosts', accessMode: 'ROLES' },
      { headers: idem() },
    );
    expect([noKeys.status, noKeys.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    const extraKeys = await w.c(
      'post',
      '/document-folders',
      { name: 'Ghosts', accessMode: 'ALL_MEMBERS', roleKeys: ['treasurer'] },
      { headers: idem() },
    );
    expect([extraKeys.status, extraKeys.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    const root = await w.c('post', '/document-folders', { name: 'Plain root' }, { headers: idem() });
    expect(root.body.data.accessMode).toBe('COMMITTEE_ONLY');
  });

  it('BR-23-1 / T23-04: system folders keep name and place but may change access; delete refuses non-empty, system and held folders', async () => {
    const sys = (await DocumentFolder.findOne({ where: { societyId: w.sid, systemKey: 'GENERAL' } }))!;
    const rename = await w.c('patch', `/document-folders/${sys.id}`, { version: sys.version, name: 'Misc' });
    expect([rename.status, rename.body.code]).toEqual([409, 'FOLDER_SYSTEM_PROTECTED']);
    const same = await w.c('patch', `/document-folders/${sys.id}`, {
      version: sys.version,
      name: 'General',
      accessMode: 'ALL_MEMBERS',
    });
    expect(same.status, JSON.stringify(same.body)).toBe(200);
    expect(same.body.data.accessMode).toBe('ALL_MEMBERS');
    const delSys = await w.c('delete', `/document-folders/${sys.id}`, {});
    expect([delSys.status, delSys.body.code]).toEqual([409, 'FOLDER_SYSTEM_PROTECTED']);
    const full = await makeFolder(w.sid, { name: 'Has a document' });
    await makeDocument(full, { status: 'ARCHIVED' }); // any status counts
    const delFull = await w.c('delete', `/document-folders/${full.id}`, {});
    expect([delFull.status, delFull.body.code]).toEqual([409, 'FOLDER_NOT_EMPTY']);
    const withChild = await makeFolder(w.sid, { name: 'Has a child' });
    await makeFolder(w.sid, { parent: withChild, name: 'Child' });
    expect((await w.c('delete', `/document-folders/${withChild.id}`, {})).body.code).toBe('FOLDER_NOT_EMPTY');
    const held = await makeFolder(w.sid, { name: 'Held', legalHold: true });
    expect((await w.c('delete', `/document-folders/${held.id}`, {})).body.code).toBe('LEGAL_HOLD_ACTIVE');
    const underHeld = await makeFolder(w.sid, { parent: held, name: 'Under held' });
    expect((await w.c('delete', `/document-folders/${underHeld.id}`, {})).body.code).toBe(
      'LEGAL_HOLD_ACTIVE',
    );
    const empty = await makeFolder(w.sid, { name: 'Empty one' });
    const stale = await w.c('delete', `/document-folders/${empty.id}`, { version: 9 });
    expect([stale.status, stale.body.code]).toEqual([409, 'STALE_VERSION']);
    const ok = await w.c('delete', `/document-folders/${empty.id}`, { version: 1 });
    expect(ok.status).toBe(204);
    expect(await audits('documents.folder.deleted', empty.id)).toBe(1);
    // the name can be reused (paranoid row has a NULL activeKey)
    const reuse = await w.c('post', '/document-folders', { name: 'Empty one' }, { headers: idem() });
    expect(reuse.status).toBe(201);
    // the treasurer cannot delete (no documents.documents.delete)
    const tre = await makeFolder(w.sid, { name: 'Treasurer cannot' });
    expect((await w.treasurer.c('delete', `/document-folders/${tre.id}`, {})).status).toBe(403);
  });

  it('BR-23-11: legal hold needs a reason and step-up; holding twice is 409 INVALID_STATE; a held folder blocks moving its subfolders out', async () => {
    const f = await makeFolder(w.sid, { name: 'Litigation' });
    const sub = await makeFolder(w.sid, { parent: f, name: 'Pleadings' });
    const short = await w.c('post', `/document-folders/${f.id}/legal-hold`, { reason: 'short' });
    expect([short.status, short.body.code]).toEqual([400, 'VALIDATION_FAILED']);
    const on = await w.c('post', `/document-folders/${f.id}/legal-hold`, {
      reason: 'Court case 12/2026 pending',
    });
    expect(on.status, JSON.stringify(on.body)).toBe(200);
    expect(on.body.data).toMatchObject({
      legalHold: true,
      legalHoldReason: 'Court case 12/2026 pending',
      version: 2,
    });
    expect(on.body.data.legalHoldAt).toBe('2026-12-07T04:30:00.000Z');
    const twice = await w.c('post', `/document-folders/${f.id}/legal-hold`, {
      reason: 'Court case 12/2026 pending',
    });
    expect([twice.status, twice.body.code]).toEqual([409, 'INVALID_STATE']);
    const out = await w.c('patch', `/document-folders/${sub.id}`, { version: 1, parentId: null });
    expect([out.status, out.body.code]).toEqual([409, 'LEGAL_HOLD_ACTIVE']);
    await staleAuth(w.adminId);
    const noStep = await w.c('delete', `/document-folders/${f.id}/legal-hold`, {
      reason: 'Case settled out of court',
    });
    expect([noStep.status, noStep.body.code]).toEqual([401, 'REAUTH_REQUIRED']);
    await freshAuth(w.adminId);
    const off = await w.c('delete', `/document-folders/${f.id}/legal-hold`, {
      reason: 'Case settled out of court',
    });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    expect(off.body.data).toMatchObject({ legalHold: false, legalHoldReason: null, legalHoldAt: null });
    const again = await w.c('delete', `/document-folders/${f.id}/legal-hold`, {
      reason: 'Case settled out of court',
    });
    expect(again.body.code).toBe('INVALID_STATE');
    expect(await audits('documents.folder.hold_set', f.id)).toBe(1);
    expect(await audits('documents.folder.hold_released', f.id)).toBe(1);
    const row = await AuditLog.findOne({
      where: { action: 'documents.folder.hold_set', entityId: String(f.id) },
    });
    expect(row!.reason).toBe('Court case 12/2026 pending');
    // committee member: no delete permission
    expect(
      (
        await w.committee.c('post', `/document-folders/${f.id}/legal-hold`, {
          reason: 'Court case 12/2026 pending',
        })
      ).status,
    ).toBe(403);
  });

  it("T23-01 / T23-02: another society's folder and a folder the caller cannot see are 404 FOLDER_NOT_FOUND; guards hold no library permission", async () => {
    const theirs = await makeFolder(other.sid, { name: 'Their folder' });
    for (const [m, p, body] of [
      ['patch', `/document-folders/${theirs.id}`, { version: 1, name: 'Mine now' }],
      ['delete', `/document-folders/${theirs.id}`, {}],
      ['post', `/document-folders/${theirs.id}/legal-hold`, { reason: 'Not my society at all' }],
      ['delete', `/document-folders/${theirs.id}/legal-hold`, { reason: 'Not my society at all' }],
    ] as const) {
      const r = await w.c(m, p, body);
      expect([p, r.status, r.body.code]).toEqual([p, 404, 'FOLDER_NOT_FOUND']);
    }
    const forOther = await w.c(
      'post',
      '/document-folders',
      { parentId: theirs.id, name: 'Sneaky' },
      { headers: idem() },
    );
    expect([forOther.status, forOther.body.code]).toEqual([404, 'FOLDER_NOT_FOUND']);
    // a ROLES folder without the caller's role: hidden even from a society admin with edit
    const admin = await memberUser(w.society, 'society_admin', { name: 'Society Admin' });
    const ac = as(await login(admin));
    const hidden = await makeFolder(w.sid, {
      name: 'Treasurer only',
      accessMode: 'ROLES',
      roleKeys: ['treasurer'],
    });
    const r = await ac('patch', `/document-folders/${hidden.id}`, { version: 1, name: 'Seen' });
    expect([r.status, r.body.code]).toEqual([404, 'FOLDER_NOT_FOUND']);
    expect(flat((await ac('get', '/document-folders')).body.data).map(f => f.id)).not.toContain(hidden.id);
    // the chairman always manages it
    expect((await w.c('patch', `/document-folders/${hidden.id}`, { version: 1, name: 'Seen' })).status).toBe(
      200,
    );
    // gate and work roles never hold documents.documents.view (BR-23-2)
    for (const role of ['guard', 'maintenance_staff']) {
      const u = await memberUser(w.society, role, { name: role });
      expect((await computeAccess(w.sid, u.id)).permissions).not.toContain('documents.documents.view');
    }
  });
});
