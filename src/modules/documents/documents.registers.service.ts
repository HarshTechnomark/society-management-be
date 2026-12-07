import { Op, type Transaction, type WhereOptions } from 'sequelize';
import type { z } from 'zod';
import { now } from '../../lib/clock';
import { enqueueAfterCommit } from '../../lib/queue';
import {
  DocumentJob,
  MemberRegisterEntry,
  Nomination,
  Resident,
  ShareCertificate,
  Unit,
  UnitResident,
} from '../../models';
import type { Ctx } from '../../types/context';
import { UnprocessableError, ValidationError } from '../../utils/errors';
import { units } from '../society-setup/society-setup.public';
import { addDays } from './documents.calc';
import { AUDIT, DOCUMENTS_QUEUE, ENTITY, ERR, JOB_ID, JOBS, type MemberClass } from './documents.constants';
import {
  activeEntriesOf,
  bump,
  canSeeContacts,
  defaultAddress,
  entryNotFound,
  entryView,
  entryViews,
  exportNotFound,
  hasMemberLink,
  iso,
  lockSociety,
  mapUnique,
  nextRegisterNo,
  nominationSetsOf,
  residentOf,
  settleNominations,
  ymdOf,
} from './documents.registers.core';
import { currentForUnit } from './documents.shares.service';
import {
  auditDoc,
  conflict,
  diff,
  docTx,
  invalidState,
  lockRow,
  notFound,
  snapshot,
  societyIdOf,
  stale,
  todayOf,
  unprocessable,
  userIdOf,
} from './documents.shared';
import { documentsPorts } from './documents.ports';
import type * as s from './documents.registers.validation';
import { importRow as importRowSchema } from './documents.registers.validation';
import type {
  CeaseResult,
  ImportResult,
  MemberEntryDetail,
  MemberEntryView,
  MyMembershipView,
  Page,
  RegisterExportView,
} from './documents.types';

/**
 * Part 23.3 member register service (BR-23-32..36). Response shapes: README 3.3. Writes lock the unit row (module 08), then the `societies`
 * row when a register serial is allocated, then the entries by ascending id (BR-23-75).
 */
type I<T extends z.ZodTypeAny> = z.infer<T>;
const bad = (field: string, message: string) => new ValidationError([{ field, message }]);
const residentNotFound = notFound('Resident');

// ------------------------------------------------------------------ list and detail
/** `GET /registers/members` (8.6; "as on" BR-23-36). */
export async function listMembers(ctx: Ctx, q: I<typeof s.memberList>): Promise<Page<MemberEntryView>> {
  const societyId = societyIdOf(ctx);
  const where: Record<string | symbol, unknown> = { societyId };
  if (q.unitId) where.unitId = q.unitId;
  if (q.status) where.status = q.status;
  if (q.memberClass) where.memberClass = q.memberClass;
  const and: unknown[] = [];
  if (q.asOn) {
    and.push({ admissionDate: { [Op.lte]: q.asOn } });
    and.push({ [Op.or]: [{ ceasedOn: null }, { ceasedOn: { [Op.gt]: q.asOn } }] });
  }
  if (q.q) {
    const like = `%${q.q.replace(/[%_\\]/g, m => `\\${m}`)}%`;
    const unitIds = (
      await Unit.findAll({
        where: { societyId, label: { [Op.like]: like } },
        attributes: ['id'],
        paranoid: false,
      })
    ).map(u => Number(u.id));
    and.push({ [Op.or]: [{ memberName: { [Op.like]: like } }, { unitId: unitIds.length ? unitIds : [0] }] });
  }
  if (and.length) where[Op.and] = and;
  const sortBy = q.sortBy ?? 'registerNo';
  const dir = (q.sortOrder ?? 'asc').toUpperCase();
  const { rows, count } = await MemberRegisterEntry.findAndCountAll({
    where: where as WhereOptions,
    order: [
      [sortBy, dir],
      ['id', 'ASC'],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return {
    data: await entryViews(rows),
    pagination: { page: q.page, limit: q.limit, total: count, totalPages: Math.ceil(count / q.limit) },
  };
}

async function detailOf(ctx: Ctx, row: MemberRegisterEntry, t?: Transaction): Promise<MemberEntryDetail> {
  return {
    ...(await entryView(row)),
    nominationSets: await nominationSetsOf(Number(row.id), canSeeContacts(ctx), t),
  };
}
/** `GET /registers/members/:id` (nominee mobiles masked without `residents.contacts.view`). */
export async function memberDetail(ctx: Ctx, id: number): Promise<MemberEntryDetail> {
  const row = await MemberRegisterEntry.findOne({ where: { id, societyId: societyIdOf(ctx) } });
  if (!row) throw entryNotFound();
  return detailOf(ctx, row);
}

// ------------------------------------------------------------------ admission (BR-23-32)
type Admission = I<typeof s.memberCreate> & { registerNo?: number };
interface Problem {
  field: string;
  code: string;
  message: string;
}
/** Date rules against today (service side, 400). Returns the entry date. */
function checkAdmissionDates(ctx: Ctx, a: { admissionDate: string; entryDate?: string }): string {
  const today = todayOf(ctx);
  if (a.admissionDate > today) throw bad('admissionDate', 'The admission date cannot be in the future');
  const entryDate = a.entryDate ?? today;
  if (entryDate > today) throw bad('entryDate', 'The entry date cannot be in the future');
  if (entryDate < a.admissionDate) throw bad('entryDate', 'Entry date cannot be before the admission date');
  return entryDate;
}
/** Guards of BR-23-32 (the unit is locked by the caller). */
async function admissionProblem(
  societyId: number,
  a: { unitId: number; residentId: number; memberClass: MemberClass; admissionDate: string },
  t: Transaction | undefined,
): Promise<Problem | null> {
  const resident = await residentOf(societyId, a.residentId, t);
  if (!resident) return { field: 'residentId', code: ERR.notFound, message: 'Resident not found' };
  if (!(await hasMemberLink(societyId, a.unitId, a.residentId, a.memberClass, a.admissionDate, t)))
    return {
      field: 'residentId',
      code: ERR.memberLinkRequired,
      message:
        a.memberClass === 'NOMINAL'
          ? 'A nominal member needs an active tenant link to the flat on the admission date'
          : 'This member needs an active owner or co-owner link to the flat on the admission date',
    };
  const active = await MemberRegisterEntry.findAll({
    where: { societyId, unitId: a.unitId, status: 'ACTIVE' },
    attributes: ['residentId', 'memberClass'],
    transaction: t,
  });
  if (active.some(e => Number(e.residentId) === a.residentId))
    return {
      field: 'residentId',
      code: ERR.memberAlreadyActive,
      message: 'This resident is already an active member of this flat',
    };
  if (a.memberClass === 'ORDINARY' && active.some(e => e.memberClass === 'ORDINARY'))
    return {
      field: 'memberClass',
      code: ERR.ordinaryMemberExists,
      message: 'This flat already has an active ordinary member',
    };
  return null;
}
const problemToError = (p: Problem) =>
  p.code === ERR.notFound
    ? residentNotFound()
    : p.code === ERR.memberLinkRequired
      ? unprocessable(p.code, p.message, p.field)
      : conflict(p.code, p.message);

/** Inserts one entry (unit and society already locked; guards already passed). */
async function insertEntry(
  ctx: Ctx,
  a: Admission,
  entryDate: string,
  registerNo: number,
  o: { sourceType: 'MANUAL' | 'IMPORT' | 'TRANSFER'; ownershipTransferId?: number | null },
  t: Transaction,
): Promise<MemberRegisterEntry> {
  const societyId = societyIdOf(ctx);
  const resident = await residentOf(societyId, a.residentId, t);
  if (!resident) throw residentNotFound();
  const ordinary = a.memberClass === 'ORDINARY';
  const address = a.address ?? (await defaultAddress(societyId, a.unitId, t));
  const row = await mapUnique(() =>
    MemberRegisterEntry.create(
      {
        societyId,
        registerNo,
        unitId: a.unitId,
        residentId: a.residentId,
        memberClass: a.memberClass,
        memberName: resident.name.slice(0, 150),
        fatherOrSpouseName: a.fatherOrSpouseName ?? null,
        address,
        occupation: a.occupation ?? null,
        admissionDate: a.admissionDate,
        entryDate,
        admissionResolutionNo: a.admissionResolutionNo ?? null,
        entranceFeePaise: a.entranceFeePaise ?? 0,
        sharesHeld: ordinary ? (a.sharesHeld ?? 0) : 0,
        shareNoFrom: ordinary ? (a.shareNoFrom ?? null) : null,
        shareNoTo: ordinary ? (a.shareNoTo ?? null) : null,
        amountPaidPaise: ordinary ? (a.amountPaidPaise ?? 0) : 0,
        sourceType: o.sourceType,
        ownershipTransferId: o.ownershipTransferId ?? null,
        notes: a.notes ?? null,
        createdBy: userIdOf(ctx),
        updatedBy: userIdOf(ctx),
      } as never,
      { transaction: t },
    ),
  );
  await auditDoc(ctx, t, {
    action: o.sourceType === 'IMPORT' ? AUDIT.registerImported : AUDIT.registerAdmitted,
    entityType: ENTITY.memberEntry,
    entityId: row.id,
    entityLabel: `#${registerNo}`,
    after: {
      registerNo,
      unitId: a.unitId,
      residentId: a.residentId,
      memberClass: a.memberClass,
      admissionDate: a.admissionDate,
      sourceType: o.sourceType,
      ...(o.ownershipTransferId ? { ownershipTransferId: o.ownershipTransferId } : {}),
    },
  });
  return row;
}

/** `POST /registers/members` (Idem). */
export async function admitMember(ctx: Ctx, input: I<typeof s.memberCreate>): Promise<MemberEntryDetail> {
  const societyId = societyIdOf(ctx);
  const entryDate = checkAdmissionDates(ctx, input);
  const row = await docTx(async t => {
    await units.lockActive(societyId, input.unitId, t);
    const p = await admissionProblem(societyId, input, t);
    if (p) throw problemToError(p);
    await lockSociety(societyId, t);
    return insertEntry(
      ctx,
      input,
      entryDate,
      await nextRegisterNo(societyId, t),
      { sourceType: 'MANUAL' },
      t,
    );
  });
  return detailOf(ctx, row);
}

export interface SharesOf {
  sharesHeld: number;
  shareNoFrom: number | null;
  shareNoTo: number | null;
  amountPaidPaise: number;
}
export const sharesOf = (e: MemberRegisterEntry): SharesOf => ({
  sharesHeld: Number(e.sharesHeld ?? 0),
  shareNoFrom: e.shareNoFrom ?? null,
  shareNoTo: e.shareNoTo ?? null,
  amountPaidPaise: Number(e.amountPaidPaise ?? 0),
});
const NO_SHARES: SharesOf = { sharesHeld: 0, shareNoFrom: null, shareNoTo: null, amountPaidPaise: 0 };

/** The ownership transfer hand-off (BR-23-41): unit and society locked by the caller; module 09 owns the link rules. */
export async function admitForTransfer(
  ctx: Ctx,
  a: {
    unitId: number;
    residentId: number;
    memberClass: MemberClass;
    admissionDate: string;
    shares?: SharesOf;
  },
  transferId: number,
  t: Transaction,
): Promise<MemberRegisterEntry> {
  const societyId = societyIdOf(ctx);
  const today = todayOf(ctx);
  const ordinaryShares = a.memberClass === 'ORDINARY' && a.shares ? a.shares : NO_SHARES;
  return insertEntry(
    ctx,
    {
      unitId: a.unitId,
      residentId: a.residentId,
      memberClass: a.memberClass,
      admissionDate: a.admissionDate,
      sharesHeld: ordinaryShares.sharesHeld,
      shareNoFrom: ordinaryShares.shareNoFrom ?? undefined,
      shareNoTo: ordinaryShares.shareNoTo ?? undefined,
      amountPaidPaise: ordinaryShares.amountPaidPaise,
    } as Admission,
    a.admissionDate > today ? a.admissionDate : today,
    await nextRegisterNo(societyId, t),
    { sourceType: 'TRANSFER', ownershipTransferId: transferId },
    t,
  );
}

// ------------------------------------------------------------------ correction (BR-23-33)
/** `PATCH /registers/members/:id`: only the six correctable fields; before / after audited. */
export async function patchMember(
  ctx: Ctx,
  id: number,
  input: I<typeof s.memberPatch>,
): Promise<MemberEntryDetail> {
  const societyId = societyIdOf(ctx);
  const row = await docTx(async t => {
    const r = await lockRow(MemberRegisterEntry, societyId, id, t, entryNotFound, { version: input.version });
    const before = snapshot(r);
    const { version: _v, ...changes } = input;
    const next = Object.fromEntries(Object.entries(changes).filter(([, val]) => val !== undefined));
    await r.update({ ...next, ...bump(r, ctx) } as never, { transaction: t });
    const d = diff(before, snapshot(r));
    await auditDoc(ctx, t, {
      action: AUDIT.registerUpdated,
      entityType: ENTITY.memberEntry,
      entityId: r.id,
      entityLabel: `#${r.registerNo}`,
      before: d.before,
      after: d.after,
    });
    return r;
  });
  return detailOf(ctx, row);
}

// ------------------------------------------------------------------ cessation (BR-23-34)
/** Ceases an ACTIVE entry (locked) and settles its nominations (no promotion). Shared with the transfer hand-off. */
export async function ceaseEntry(
  ctx: Ctx,
  e: MemberRegisterEntry,
  input: { ceasedOn: string; cessationReason: string; notes?: string | null; ownershipTransferId?: number },
  nominations: 'REVOKE' | 'EFFECT' | 'KEEP',
  t: Transaction,
): Promise<{ nominationSetNo: number | null }> {
  await e.update(
    {
      status: 'CEASED',
      ceasedOn: input.ceasedOn,
      cessationReason: input.cessationReason,
      ...(input.notes ? { notes: input.notes } : {}),
      ...bump(e, ctx),
    } as never,
    { transaction: t },
  );
  await auditDoc(ctx, t, {
    action: AUDIT.registerCeased,
    entityType: ENTITY.memberEntry,
    entityId: e.id,
    entityLabel: `#${e.registerNo}`,
    after: {
      status: 'CEASED',
      ceasedOn: input.ceasedOn,
      cessationReason: input.cessationReason,
      ...(input.ownershipTransferId ? { ownershipTransferId: input.ownershipTransferId } : {}),
    },
  });
  if (nominations === 'KEEP') return { nominationSetNo: null };
  const setNo = await settleNominations(
    ctx,
    e,
    nominations,
    nominations === 'EFFECT' ? input.ceasedOn : todayOf(ctx),
    'Member ceased',
    t,
  );
  return { nominationSetNo: setNo };
}
/** Makes an ACTIVE entry ORDINARY with the given shares (after the previous ORDINARY ceased or was demoted). */
export async function promoteEntry(
  ctx: Ctx,
  e: MemberRegisterEntry,
  shares: SharesOf,
  shareCertificateId: number | null,
  t: Transaction,
): Promise<void> {
  const before = snapshot(e);
  await mapUnique(() =>
    e.update({ memberClass: 'ORDINARY', ...shares, shareCertificateId, ...bump(e, ctx) } as never, {
      transaction: t,
    }),
  );
  const d = diff(before, snapshot(e));
  await auditDoc(ctx, t, {
    action: AUDIT.registerUpdated,
    entityType: ENTITY.memberEntry,
    entityId: e.id,
    entityLabel: `#${e.registerNo}`,
    before: d.before,
    after: d.after,
    reason: 'Promoted to ordinary member',
  });
}
/** Demotes an ACTIVE ORDINARY entry to JOINT (a transfer names another primary). */
export async function demoteEntry(ctx: Ctx, e: MemberRegisterEntry, t: Transaction): Promise<void> {
  await e.update({ memberClass: 'JOINT', ...NO_SHARES, ...bump(e, ctx) } as never, { transaction: t });
  await auditDoc(ctx, t, {
    action: AUDIT.registerUpdated,
    entityType: ENTITY.memberEntry,
    entityId: e.id,
    entityLabel: `#${e.registerNo}`,
    before: { memberClass: 'ORDINARY' },
    after: { memberClass: 'JOINT' },
    reason: 'Another owner became the primary member',
  });
}

/** `POST /registers/members/:id/cease` (step-up). */
export async function ceaseMember(
  ctx: Ctx,
  id: number,
  input: I<typeof s.memberCease>,
): Promise<CeaseResult> {
  const societyId = societyIdOf(ctx);
  const head = await MemberRegisterEntry.findOne({ where: { id, societyId }, attributes: ['id', 'unitId'] });
  if (!head) throw entryNotFound();
  const out = await docTx(async t => {
    // lock order: unit row first (an archived flat can still lose its member, so lock the row directly)
    await Unit.findOne({ where: { id: head.unitId, societyId }, transaction: t, lock: t.LOCK.UPDATE });
    const e = await lockRow(MemberRegisterEntry, societyId, id, t, entryNotFound);
    if (e.version !== input.version) throw stale();
    if (e.status !== 'ACTIVE') throw invalidState('This membership has already ceased');
    if (input.ceasedOn < ymdOf(e.admissionDate)!)
      throw bad('ceasedOn', 'The cessation date cannot be before the admission date');
    if (input.ceasedOn > addDays(todayOf(ctx), 30))
      throw bad('ceasedOn', 'The cessation date can be at most 30 days ahead');
    const active = await activeEntriesOf(societyId, head.unitId, t);
    const joints = active.filter(r => r.memberClass === 'JOINT' && Number(r.id) !== id);
    let promote: MemberRegisterEntry | null = null;
    if (e.memberClass === 'ORDINARY' && joints.length) {
      promote = joints.find(j => Number(j.id) === input.promoteEntryId) ?? null;
      if (!promote)
        throw unprocessable(
          ERR.primaryMemberRequired,
          'Choose the joint member who becomes the ordinary member',
          'promoteEntryId',
        );
    } else if (input.promoteEntryId)
      throw bad('promoteEntryId', 'Only an ordinary member with active joint members names a promotion');
    const shares = sharesOf(e);
    const certId = e.shareCertificateId ? Number(e.shareCertificateId) : null;
    await ceaseEntry(
      ctx,
      e,
      { ceasedOn: input.ceasedOn, cessationReason: input.cessationReason, notes: input.notes },
      input.cessationReason === 'DECEASED' ? 'KEEP' : 'REVOKE',
      t,
    );
    if (promote) await promoteEntry(ctx, promote, shares, certId, t);
    return { e, promote };
  });
  return {
    ceased: await entryView(out.e),
    promoted: out.promote ? await entryView(out.promote) : null,
  };
}

// ------------------------------------------------------------------ import (BR-23-35)
type ImportRow = I<typeof s.importRow>;
type RowError = { row: number; field: string; code: string; message: string };
/** Parses every row with `importRow`: the parsed rows (with their 1-based number) and one error per bad field. */
function parseRows(rows: Record<string, unknown>[]): {
  rows: { n: number; r: ImportRow }[];
  errors: RowError[];
} {
  const out: { n: number; r: ImportRow }[] = [];
  const errors: RowError[] = [];
  for (const [i, raw] of rows.entries()) {
    const p = importRowSchema.safeParse(raw);
    if (p.success) out.push({ n: i + 1, r: p.data });
    else {
      const seen = new Set<string>();
      for (const issue of p.error.issues) {
        // one error per field (a date that fails the format also fails the "real date" check)
        const field = issue.path.map(String).join('.') || 'row';
        if (seen.has(field)) continue;
        seen.add(field);
        errors.push({
          row: i + 1,
          field,
          code: ERR.validationFailed,
          message:
            issue.code === 'unrecognized_keys'
              ? `Unknown column: ${issue.keys.join(', ')}`
              : issue.code === 'invalid_type' && issue.input === undefined
                ? 'Required'
                : issue.message,
        });
      }
    }
  }
  return { rows: out, errors };
}
/** Resolves and validates every row (no writes). Errors carry the 1-based row number. */
async function resolveRows(
  ctx: Ctx,
  rows: { n: number; r: ImportRow }[],
  t?: Transaction,
): Promise<{ ok: { a: Admission; entryDate: string }[]; errors: RowError[] }> {
  const societyId = societyIdOf(ctx);
  const today = todayOf(ctx);
  const errors: RowError[] = [];
  const ok: { a: Admission; entryDate: string }[] = [];
  const seenResident = new Set<string>();
  const seenOrdinary = new Set<number>();
  const seenNo = new Set<number>();
  for (const { n, r } of rows) {
    const err = (field: string, code: string, message: string) =>
      errors.push({ row: n, field, code, message });
    const u = await Unit.findOne({
      where: { societyId, status: 'ACTIVE', ...(r.unitId ? { id: r.unitId } : { label: r.unitLabel }) },
      attributes: ['id'],
      transaction: t,
    });
    if (!u) {
      err(r.unitId ? 'unitId' : 'unitLabel', ERR.notFound, 'Flat not found');
      continue;
    }
    const unitId = Number(u.id);
    let residentId = r.residentId;
    if (!residentId) {
      const linked = await UnitResident.findAll({
        where: { societyId, unitId },
        attributes: ['residentId'],
        transaction: t,
      });
      const people = await Resident.findAll({
        where: { societyId, id: [...new Set(linked.map(l => Number(l.residentId)))] },
        transaction: t,
      });
      const want = (r.residentName ?? '').trim().toLowerCase();
      const match = people.filter(p => p.name.trim().toLowerCase() === want);
      if (match.length !== 1) {
        err(
          'residentName',
          ERR.notFound,
          match.length
            ? 'More than one resident of the flat has this name'
            : 'No resident of the flat has this name',
        );
        continue;
      }
      residentId = Number(match[0]!.id);
    }
    const entryDate = r.entryDate ?? today;
    if (r.admissionDate > today) {
      err('admissionDate', ERR.validationFailed, 'The admission date cannot be in the future');
      continue;
    }
    if (entryDate > today || entryDate < r.admissionDate) {
      err('entryDate', ERR.validationFailed, 'The entry date must be between the admission date and today');
      continue;
    }
    const { unitLabel: _l, residentName: _n, ...rest } = r;
    const a = { ...rest, unitId, residentId } as Admission;
    const p = await admissionProblem(societyId, a, t);
    if (p) {
      err(p.field, p.code, p.message);
      continue;
    }
    const key = `${unitId}:${residentId}`;
    if (seenResident.has(key)) {
      err('residentId', ERR.memberAlreadyActive, 'This resident appears twice for the flat');
      continue;
    }
    if (a.memberClass === 'ORDINARY' && seenOrdinary.has(unitId)) {
      err('memberClass', ERR.ordinaryMemberExists, 'Two ordinary members for one flat');
      continue;
    }
    if (r.registerNo !== undefined) {
      const taken =
        seenNo.has(r.registerNo) ||
        (await MemberRegisterEntry.count({
          where: { societyId, registerNo: r.registerNo },
          transaction: t,
        })) > 0;
      if (taken) {
        err('registerNo', 'REGISTER_NO_TAKEN', 'This register number is already used');
        continue;
      }
      seenNo.add(r.registerNo);
    }
    seenResident.add(key);
    if (a.memberClass === 'ORDINARY') seenOrdinary.add(unitId);
    ok.push({ a, entryDate });
  }
  return { ok, errors };
}

/** `POST /registers/members/import` (step-up): a dry run validates; a real run is all-or-nothing (`422 IMPORT_INVALID`). */
export async function importMembers(ctx: Ctx, input: I<typeof s.memberImport>): Promise<ImportResult> {
  const societyId = societyIdOf(ctx);
  const parsed = parseRows(input.rows);
  const invalidOf = (errors: RowError[]) =>
    new UnprocessableError(
      ERR.importInvalid,
      'Some rows are invalid; nothing was imported',
      errors.map(e => ({
        field: `rows.${e.row}.${e.field}`,
        message: e.message,
        row: e.row,
        code: e.code,
      })),
    );
  if (input.dryRun) {
    const { ok, errors } = await resolveRows(ctx, parsed.rows);
    const all = [...parsed.errors, ...errors].sort((x, y) => x.row - y.row);
    return { valid: ok.length, invalid: new Set(all.map(e => e.row)).size, errors: all };
  }
  if (parsed.errors.length) throw invalidOf(parsed.errors);
  const rows = parsed.rows.map(x => x.r);
  const ids = await docTx(async t => {
    const unitIds = (
      await Unit.findAll({
        where: {
          societyId,
          [Op.or]: [
            { id: rows.map(r => r.unitId).filter((v): v is number => !!v) },
            { label: rows.map(r => r.unitLabel).filter((v): v is string => !!v) },
          ],
        },
        attributes: ['id'],
        order: [['id', 'ASC']],
        transaction: t,
      })
    ).map(u => Number(u.id));
    for (const id of unitIds) await Unit.findOne({ where: { id }, transaction: t, lock: t.LOCK.UPDATE });
    await lockSociety(societyId, t);
    const { ok, errors } = await resolveRows(ctx, parsed.rows, t);
    if (errors.length) throw invalidOf(errors);
    const out: number[] = [];
    // given numbers first, then the serial continues after the maximum
    for (const r of ok.filter(x => x.a.registerNo !== undefined))
      out.push(
        Number((await insertEntry(ctx, r.a, r.entryDate, r.a.registerNo!, { sourceType: 'IMPORT' }, t)).id),
      );
    for (const r of ok.filter(x => x.a.registerNo === undefined))
      out.push(
        Number(
          (
            await insertEntry(
              ctx,
              r.a,
              r.entryDate,
              await nextRegisterNo(societyId, t),
              { sourceType: 'IMPORT' },
              t,
            )
          ).id,
        ),
      );
    return out;
  });
  return { imported: ids.length, entryIds: ids.sort((a, b) => a - b) };
}

// ------------------------------------------------------------------ exports (BR-23-36)
async function exportView(row: DocumentJob): Promise<RegisterExportView> {
  const p = (row.params ?? {}) as { register?: string; format?: string; asOn?: string | null };
  let url: string | null = null;
  let expiresAt: string | null = null;
  if (row.status === 'READY' && row.fileId && (!row.expiresAt || row.expiresAt.getTime() > now().getTime())) {
    const link = await documentsPorts().files.downloadUrl(Number(row.fileId), {
      ttlMinutes: 5,
      disposition: 'attachment',
    });
    if (link) {
      url = link.url;
      expiresAt = link.expiresAt.toISOString();
    }
  }
  return {
    id: Number(row.id),
    register: p.register as RegisterExportView['register'],
    format: p.format as RegisterExportView['format'],
    asOn: p.asOn ?? null,
    status: row.status,
    url,
    expiresAt,
    errorCode: row.errorCode ?? null,
    createdAt: iso(row.createdAt)!,
    completedAt: iso(row.completedAt),
  };
}
/** `POST /registers/exports` (Idem, step-up, 10 an hour): queues `documents:export-register`. */
export async function startRegisterExport(
  ctx: Ctx,
  input: I<typeof s.registerExportCreate>,
): Promise<RegisterExportView> {
  const societyId = societyIdOf(ctx);
  if (input.asOn && input.asOn > todayOf(ctx)) throw bad('asOn', 'The "as on" date cannot be in the future');
  const row = await docTx(async t => {
    const job = await DocumentJob.create(
      {
        societyId,
        kind: 'REGISTER_EXPORT',
        params: { register: input.register, format: input.format, asOn: input.asOn ?? null },
        status: 'QUEUED',
        requestedBy: userIdOf(ctx),
      } as never,
      { transaction: t },
    );
    await auditDoc(ctx, t, {
      action: AUDIT.registerExported,
      entityType: ENTITY.registerExport,
      entityId: job.id,
      after: { register: input.register, format: input.format, asOn: input.asOn ?? null, status: 'QUEUED' },
    });
    enqueueAfterCommit(
      t,
      DOCUMENTS_QUEUE,
      JOBS.exportRegister,
      { societyId, exportId: Number(job.id) },
      { jobId: JOB_ID.registerExport(Number(job.id)) },
    );
    return job;
  });
  return exportView(row);
}
/** `GET /registers/exports/:id`: the requester only (the file is theirs); anyone else 404. */
export async function registerExportStatus(ctx: Ctx, id: number): Promise<RegisterExportView> {
  const row = await DocumentJob.findOne({
    where: { id, societyId: societyIdOf(ctx), kind: 'REGISTER_EXPORT' },
  });
  if (!row || Number(row.requestedBy) !== userIdOf(ctx)) throw exportNotFound();
  return exportView(row);
}

// ------------------------------------------------------------------ my membership (8.7)
/** `GET /me/membership`: owned and co-owned flats of the caller. */
export async function myMembership(ctx: Ctx): Promise<MyMembershipView> {
  const societyId = societyIdOf(ctx);
  const owned = [
    ...new Set((ctx.unitLinks ?? []).filter(l => l.relation === 'OWNER').map(l => l.unitId)),
  ].sort((a, b) => a - b);
  if (!owned.length || !ctx.user) return { units: [] };
  const residentIds = (
    await Resident.findAll({ where: { societyId, userId: ctx.user.id }, attributes: ['id'] })
  ).map(r => Number(r.id));
  const labels = new Map(
    (await Unit.findAll({ where: { id: owned }, attributes: ['id', 'label'], paranoid: false })).map(u => [
      Number(u.id),
      u.label,
    ]),
  );
  const out: MyMembershipView['units'] = [];
  for (const unitId of owned) {
    const e = residentIds.length
      ? await MemberRegisterEntry.findOne({
          where: { societyId, unitId, residentId: residentIds, status: 'ACTIVE' },
          order: [['id', 'DESC']],
        })
      : null;
    const cert = await currentForUnit(societyId, unitId);
    const active = e
      ? await Nomination.findAll({ where: { memberEntryId: e.id, status: 'ACTIVE' }, attributes: ['setNo'] })
      : [];
    const pdfReady = cert
      ? (await ShareCertificate.findByPk(cert.id, { attributes: ['pdfStatus'] }))?.pdfStatus === 'READY'
      : false;
    out.push({
      unitId,
      unitLabel: labels.get(unitId) ?? `Unit ${unitId}`,
      entry: e
        ? {
            id: Number(e.id),
            registerNo: e.registerNo,
            memberName: e.memberName,
            memberClass: e.memberClass,
            admissionDate: ymdOf(e.admissionDate)!,
            sharesHeld: Number(e.sharesHeld ?? 0),
            shareNoFrom: e.shareNoFrom ?? null,
            shareNoTo: e.shareNoTo ?? null,
            status: e.status,
          }
        : null,
      shareCertificate: cert
        ? {
            id: cert.id,
            certificateNo: cert.certificateNo,
            certificateType: cert.certificateType as never,
            holderNames: cert.holderNames,
            sharesCount: cert.sharesCount,
            shareNoFrom: cert.shareNoFrom,
            shareNoTo: cert.shareNoTo,
            issueDate: cert.issueDate,
            pdfReady,
          }
        : null,
      nominationsCount: active.length,
      activeNominationSetNo: active[0]?.setNo ?? null,
    });
  }
  return { units: out };
}
