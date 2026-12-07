import { Op, UniqueConstraintError, literal, type Transaction, type WhereOptions } from 'sequelize';
import { Asset, Vendor, VendorContract } from '../../models';
import { now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import { ConflictError, UnprocessableError, ValidationError } from '../../utils/errors';
import {
  AUDIT,
  ASSET_ENDED,
  CONTRACT_ACTIVE_EDITABLE,
  ENTITY,
  ERR,
  LIMITS,
  type ContractStatus,
} from './vendors.constants';
import { assertTransition } from './vendors.state';
import {
  assetNotFound,
  auditVendors,
  checkVersion,
  contractNotFound,
  findRow,
  invalidState,
  lockRow,
  selectRows,
  snapshot,
  societyIdOf,
  todayOf,
  userIdOf,
  vendorNotFound,
  vendorsSettings,
  vendorsTx,
} from './vendors.shared';
import { addDaysYmd, addYearsYmd, daysBetween } from './vendors.time';
import type { Paged, Warning } from './vendors.types';
import { fileRefs, relinkFiles, userRefs, refOf, vendorRef } from './vendors.vendors.dto';
import { assertVendorActive, kycExpiryCheck } from './vendors.vendors.service';
import { vendorsPorts } from './vendors.ports';
import type * as v from './vendors.vendors.validation';

/**
 * Part 21.1: vendor contracts and AMCs (8.2, BR-21-15 … 20, state machine 6.3). Covered assets carry `assets.amcContractId`; the link is written
 * when the contract is saved (DRAFT or ACTIVE) because the table has no other place for the list (README deviation of 21.1). Documents are files
 * of purpose `VENDOR_DOCUMENT` owned by `vendor_contract`. Lock order: vendor → contract → assets.
 */

const bump = (row: VendorContract, ctx: Ctx) => {
  row.version += 1;
  row.updatedBy = userIdOf(ctx);
};
const datesError = (message: string, field = 'endDate') =>
  new UnprocessableError(ERR.invalidContractDates, message, [{ field, message }]);
/** BR-21-15: `endDate ≥ startDate`, at most 10 years. */
function assertDates(startDate: string, endDate: string): void {
  if (endDate < startDate) throw datesError('The end date must be on or after the start date');
  if (endDate > addDaysYmd(addYearsYmd(startDate, LIMITS.contractYearsMax), -1))
    throw datesError(`A contract runs for at most ${LIMITS.contractYearsMax} years`);
}
/** Stored descending, comma separated (`60,30,7`, BR-21-17). */
const reminderText = (days: number[]) => [...new Set(days)].sort((a, b) => b - a).join(',');
export const reminderList = (s: string | null | undefined): number[] =>
  String(s ?? '')
    .split(',')
    .map(Number)
    .filter(n => Number.isInteger(n) && n > 0);
const assetBump = () => literal('version + 1') as never;

// ------------------------------------------------------------------ covered assets
/** 8.2.2 `assetIds`: live assets of the society, not RETIRED or DISPOSED (`404 ASSET_NOT_FOUND`, `422 ASSET_NOT_ACTIVE`). */
async function checkAssets(societyId: number, ids: number[], t: Transaction): Promise<void> {
  if (!ids.length) return;
  const rows = await Asset.findAll({
    where: { societyId, id: { [Op.in]: ids } },
    attributes: ['id', 'status'],
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  if (rows.length !== ids.length) throw assetNotFound();
  const ended = rows.find(a => ASSET_ENDED.includes(a.status));
  if (ended)
    throw new UnprocessableError(ERR.assetNotActive, 'A retired or disposed asset cannot be covered', [
      { field: 'assetIds', message: `Asset ${ended.id} is ${ended.status}`, assetId: ended.id },
    ]);
}
const coveredIds = async (societyId: number, contractId: number, t?: Transaction): Promise<number[]> =>
  (
    await Asset.findAll({
      where: { societyId, amcContractId: contractId },
      attributes: ['id'],
      order: [['id', 'ASC']],
      transaction: t,
    })
  ).map(a => a.id);
/** Sets `amcContractId` on `next` and clears it on assets of this contract that are no longer listed; asset versions bumped. */
async function setCovered(
  societyId: number,
  contractId: number,
  next: number[],
  t: Transaction,
): Promise<void> {
  const current = await coveredIds(societyId, contractId, t);
  const drop = current.filter(id => !next.includes(id));
  const add = next.filter(id => !current.includes(id));
  if (drop.length)
    await Asset.update(
      { amcContractId: null, version: assetBump() },
      { where: { societyId, id: { [Op.in]: drop } }, transaction: t },
    );
  if (add.length)
    await Asset.update(
      { amcContractId: contractId, version: assetBump() },
      { where: { societyId, id: { [Op.in]: add } }, transaction: t },
    );
}

// ------------------------------------------------------------------ DTOs (README 3.2)
async function listItems(rows: VendorContract[], today: string, t?: Transaction) {
  if (!rows.length) return [];
  const vendors = await Vendor.findAll({
    where: { id: { [Op.in]: [...new Set(rows.map(r => r.vendorId))] } },
    attributes: ['id', 'vendorCode', 'legalName', 'tradeName'],
    paranoid: false,
    transaction: t,
  });
  const counts = await selectRows<{ c: number; n: number | string }>(
    'SELECT amcContractId AS c, COUNT(*) AS n FROM assets WHERE amcContractId IN (:ids) AND deletedAt IS NULL GROUP BY amcContractId',
    { ids: rows.map(r => r.id) },
    t,
  );
  return rows.map(r => {
    const vd = vendors.find(x => x.id === r.vendorId);
    return {
      id: r.id,
      vendor: vd ? vendorRef(vd) : { id: r.vendorId, vendorCode: '', legalName: '', tradeName: null },
      contractRef: r.contractRef ?? null,
      title: r.title,
      contractType: r.contractType,
      startDate: r.startDate,
      endDate: r.endDate,
      valuePaise: Number(r.valuePaise),
      billingCycle: r.billingCycle,
      status: r.status,
      daysToExpiry: daysBetween(today, r.endDate),
      coveredAssetCount: Number(counts.find(c => Number(c.c) === r.id)?.n ?? 0),
    };
  });
}

async function detailDto(r: VendorContract, today: string, t?: Transaction) {
  const [item] = await listItems([r], today, t);
  const assets = await Asset.findAll({
    where: { societyId: r.societyId, amcContractId: r.id },
    attributes: ['id', 'assetCode', 'name'],
    order: [['id', 'ASC']],
    transaction: t,
  });
  const prev = r.previousContractId
    ? await VendorContract.findByPk(r.previousContractId, {
        attributes: ['id', 'title', 'status'],
        transaction: t,
      })
    : null;
  const next = await VendorContract.findOne({
    where: { previousContractId: r.id },
    attributes: ['id', 'title', 'status'],
    transaction: t,
  });
  const users = await userRefs([r.createdBy, r.activatedBy], t);
  return {
    ...item!,
    scope: r.scope ?? null,
    gstIncluded: !!r.gstIncluded,
    installmentPaise: r.installmentPaise == null ? null : Number(r.installmentPaise),
    slaResponseHours: r.slaResponseHours ?? null,
    slaResolutionHours: r.slaResolutionHours ?? null,
    visitsPerYear: r.visitsPerYear ?? null,
    penaltyTerms: r.penaltyTerms ?? null,
    reminderDays: reminderList(r.reminderDays),
    lastReminderDays: r.lastReminderDays ?? null,
    previousContractId: r.previousContractId ?? null,
    activatedAt: r.activatedAt ? r.activatedAt.toISOString() : null,
    activatedBy: refOf(users, r.activatedBy),
    terminatedOn: r.terminatedOn ?? null,
    terminationReason: r.terminationReason ?? null,
    documents: await fileRefs(vendorsPorts().files.list('vendor_contract', r.id)),
    coveredAssets: assets.map(a => ({ id: a.id, assetCode: a.assetCode, name: a.name })),
    previous: prev ? { id: prev.id, title: prev.title, status: prev.status } : null,
    renewal: next ? { id: next.id, title: next.title, status: next.status } : null,
    createdBy: refOf(users, r.createdBy),
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
    version: r.version,
  };
}

const auditRow = (r: VendorContract): Record<string, unknown> => ({ ...snapshot(r) });

// ------------------------------------------------------------------ 8.2.1
export async function listContracts(ctx: Ctx, q: v.ContractListQuery): Promise<Paged<unknown>> {
  const sid = societyIdOf(ctx);
  const today = todayOf(ctx);
  const and: WhereOptions[] = [{ societyId: sid }];
  if (q.vendorId) and.push({ vendorId: q.vendorId });
  if (q.status?.length) and.push({ status: { [Op.in]: q.status } });
  if (q.contractType) and.push({ contractType: q.contractType });
  if (q.expiringWithinDays)
    and.push({ status: 'ACTIVE', endDate: { [Op.lte]: addDaysYmd(today, q.expiringWithinDays) } });
  const sortBy = q.sortBy ?? 'endDate';
  const dir = (q.sortOrder ?? (sortBy === 'createdAt' ? 'desc' : 'asc')).toUpperCase();
  const { rows, count } = await VendorContract.findAndCountAll({
    where: { [Op.and]: and },
    order: [
      [sortBy, dir],
      ['id', 'ASC'],
    ],
    limit: q.limit,
    offset: (q.page - 1) * q.limit,
  });
  return {
    data: await listItems(rows, today),
    pagination: { page: q.page, limit: q.limit, total: count, totalPages: Math.ceil(count / q.limit) },
  };
}

export async function contractDetail(ctx: Ctx, id: number): Promise<unknown> {
  return detailDto(await findRow(VendorContract, societyIdOf(ctx), id, contractNotFound), todayOf(ctx));
}

// ------------------------------------------------------------------ 8.2.2
export async function createContract(ctx: Ctx, input: v.ContractCreateInput): Promise<unknown> {
  const sid = societyIdOf(ctx);
  assertDates(input.startDate, input.endDate);
  const reminders = input.reminderDays ?? (await vendorsSettings(sid)).contractReminderDays;
  return vendorsTx(async t => {
    await lockRow(Vendor, sid, input.vendorId, t, vendorNotFound);
    const row = await VendorContract.create(
      {
        societyId: sid,
        vendorId: input.vendorId,
        contractRef: input.contractRef ?? null,
        title: input.title,
        contractType: input.contractType,
        scope: input.scope ?? null,
        startDate: input.startDate,
        endDate: input.endDate,
        valuePaise: input.valuePaise,
        gstIncluded: input.gstIncluded,
        billingCycle: input.billingCycle,
        installmentPaise: input.installmentPaise ?? null,
        slaResponseHours: input.slaResponseHours ?? null,
        slaResolutionHours: input.slaResolutionHours ?? null,
        visitsPerYear: input.visitsPerYear ?? null,
        penaltyTerms: input.penaltyTerms ?? null,
        reminderDays: reminderText(reminders.length ? reminders : [60, 30, 7]),
        status: 'DRAFT',
        createdBy: userIdOf(ctx),
        updatedBy: userIdOf(ctx),
      },
      { transaction: t },
    );
    await checkAssets(sid, input.assetIds, t);
    await setCovered(sid, row.id, input.assetIds, t);
    await relinkFiles(ctx, 'vendor_contract', row.id, [], input.fileIds, t, 'fileIds');
    await auditVendors(ctx, t, {
      action: AUDIT.contractCreated,
      entityType: ENTITY.contract,
      entityId: row.id,
      entityLabel: row.title,
      after: { ...auditRow(row), assetIds: input.assetIds, fileIds: input.fileIds },
    });
    return { ...(await detailDto(row, todayOf(ctx), t)), warnings: [] as Warning[] };
  });
}

export async function patchContract(ctx: Ctx, id: number, input: v.ContractPatchInput): Promise<unknown> {
  const sid = societyIdOf(ctx);
  return vendorsTx(async t => {
    const row = await lockRow(VendorContract, sid, id, t, contractNotFound, { version: input.version });
    const { version: _v, assetIds, fileIds, reminderDays, ...fields } = input;
    if (row.status !== 'DRAFT' && row.status !== 'ACTIVE')
      throw invalidState('This contract can no longer be edited');
    if (row.status === 'ACTIVE') {
      const locked = Object.keys(input).filter(
        k => k !== 'version' && !(CONTRACT_ACTIVE_EDITABLE as readonly string[]).includes(k),
      );
      if (locked.length) throw invalidState(`An active contract cannot change ${locked.join(', ')}`);
    }
    const before = auditRow(row);
    const startDate = fields.startDate ?? row.startDate;
    const endDate = fields.endDate ?? row.endDate;
    if (fields.startDate !== undefined || fields.endDate !== undefined) assertDates(startDate, endDate);
    const value = fields.valuePaise ?? Number(row.valuePaise);
    const inst = fields.installmentPaise !== undefined ? fields.installmentPaise : row.installmentPaise;
    if (inst != null && Number(inst) > value)
      throw new ValidationError([
        { field: 'installmentPaise', message: 'Must not exceed the contract value' },
      ]);
    const resp = fields.slaResponseHours !== undefined ? fields.slaResponseHours : row.slaResponseHours;
    const reso = fields.slaResolutionHours !== undefined ? fields.slaResolutionHours : row.slaResolutionHours;
    if (resp != null && reso != null && reso < resp)
      throw new ValidationError([
        { field: 'slaResolutionHours', message: 'Must be at least the response time' },
      ]);
    for (const [k, val] of Object.entries(fields))
      if (val !== undefined) (row as unknown as Record<string, unknown>)[k] = val;
    if (reminderDays !== undefined) {
      const txt = reminderText(reminderDays ?? (await vendorsSettings(sid)).contractReminderDays);
      if (txt !== row.reminderDays) {
        row.reminderDays = txt;
        row.lastReminderDays = null;
      }
    }
    const extra: Record<string, unknown> = {};
    if (assetIds !== undefined) {
      await checkAssets(sid, assetIds, t);
      await setCovered(sid, row.id, assetIds, t);
      extra.assetIds = assetIds;
    }
    if (fileIds !== undefined) {
      const current = vendorsPorts().files.list('vendor_contract', row.id);
      await relinkFiles(ctx, 'vendor_contract', row.id, current, fileIds, t, 'fileIds');
      extra.fileIds = fileIds;
    }
    bump(row, ctx);
    await row.save({ transaction: t });
    const after = auditRow(row);
    const changed = Object.keys(after).filter(
      k =>
        !['version', 'updatedAt', 'updatedBy'].includes(k) &&
        JSON.stringify(after[k]) !== JSON.stringify(before[k]),
    );
    await auditVendors(ctx, t, {
      action: AUDIT.contractUpdated,
      entityType: ENTITY.contract,
      entityId: row.id,
      entityLabel: row.title,
      before: Object.fromEntries(changed.map(k => [k, before[k]])),
      after: { ...Object.fromEntries(changed.map(k => [k, after[k]])), ...extra },
    });
    return { ...(await detailDto(row, todayOf(ctx), t)), warnings: [] as Warning[] };
  });
}

// ------------------------------------------------------------------ 8.2.3
/** Lock order vendor → contract: read the contract's vendor id first, then lock both. */
async function lockWithVendor(sid: number, id: number, t: Transaction, version: number) {
  const peek = await findRow(VendorContract, sid, id, contractNotFound, t);
  const vendor = await Vendor.findOne({
    where: { id: peek.vendorId, societyId: sid },
    transaction: t,
    lock: t.LOCK.UPDATE,
  });
  const row = await lockRow(VendorContract, sid, id, t, contractNotFound, { version });
  return { row, vendor };
}

export async function activateContract(ctx: Ctx, id: number, version: number): Promise<unknown> {
  const sid = societyIdOf(ctx);
  const today = todayOf(ctx);
  return vendorsTx(async t => {
    const { row, vendor } = await lockWithVendor(sid, id, t, version);
    if (row.status !== 'DRAFT') throw invalidState('Only a draft contract can be activated');
    if (!vendor) throw vendorNotFound();
    assertVendorActive(vendor);
    const warnings = await kycExpiryCheck(ctx, vendor);
    if (row.endDate < today) throw datesError('The end date has already passed');
    // BR-21-19: the renewal takes over from the previous contract and its assets
    if (row.previousContractId) {
      const prev = await VendorContract.findOne({
        where: { id: row.previousContractId, societyId: sid },
        transaction: t,
        lock: t.LOCK.UPDATE,
      });
      if (prev && (prev.status === 'ACTIVE' || prev.status === 'EXPIRED')) {
        const from = prev.status;
        assertTransition('contract', from, 'RENEWED');
        prev.status = 'RENEWED';
        bump(prev, ctx);
        await prev.save({ transaction: t });
        await Asset.update(
          { amcContractId: row.id, version: assetBump() },
          { where: { societyId: sid, amcContractId: prev.id }, transaction: t },
        );
        await auditVendors(ctx, t, {
          action: AUDIT.contractUpdated,
          entityType: ENTITY.contract,
          entityId: prev.id,
          entityLabel: prev.title,
          before: { status: from },
          after: { status: 'RENEWED', renewalId: row.id },
        });
      }
    }
    assertTransition('contract', row.status, 'ACTIVE');
    row.status = 'ACTIVE';
    row.activatedAt = now();
    row.activatedBy = userIdOf(ctx);
    row.lastReminderDays = null;
    bump(row, ctx);
    await row.save({ transaction: t });
    await auditVendors(ctx, t, {
      action: AUDIT.contractActivated,
      entityType: ENTITY.contract,
      entityId: row.id,
      entityLabel: row.title,
      before: { status: 'DRAFT' },
      after: { status: row.status, activatedAt: row.activatedAt },
    });
    return { ...(await detailDto(row, today, t)), warnings };
  });
}

export async function terminateContract(
  ctx: Ctx,
  id: number,
  input: v.ContractTerminateInput,
): Promise<unknown> {
  const sid = societyIdOf(ctx);
  const today = todayOf(ctx);
  return vendorsTx(async t => {
    const row = await lockRow(VendorContract, sid, id, t, contractNotFound, { version: input.version });
    if (row.status !== 'ACTIVE') throw invalidState('Only an active contract can be terminated');
    if (input.terminatedOn > today || input.terminatedOn < row.startDate)
      throw datesError('The termination date must be between the start date and today', 'terminatedOn');
    const from: ContractStatus = row.status;
    row.status = 'TERMINATED';
    row.terminatedOn = input.terminatedOn;
    row.terminationReason = input.reason;
    bump(row, ctx);
    await row.save({ transaction: t });
    await auditVendors(ctx, t, {
      action: AUDIT.contractTerminated,
      entityType: ENTITY.contract,
      entityId: row.id,
      entityLabel: row.title,
      before: { status: from },
      after: { status: row.status, terminatedOn: row.terminatedOn },
      reason: input.reason,
    });
    return { ...(await detailDto(row, today, t)), warnings: [] as Warning[] };
  });
}

/**
 * BR-21-19 / 8.2.3: a renewal without `title` gets the next period's title. Years in the old title move by the gap
 * between the start years ("Lift AMC 2026-27" → "Lift AMC 2027-28", "Pest control 2026" → "Pest control 2027");
 * a title without a year gets the new financial year ("Annual maintenance" → "Annual maintenance 2027-28").
 * A renewal starting in the same calendar year keeps a title that carries a year (send `title` then).
 */
export function renewalTitle(oldTitle: string, oldStart: string, newStart: string): string {
  const shift = Number(newStart.slice(0, 4)) - Number(oldStart.slice(0, 4));
  const yearRe = /\b(19|20)(\d{2})(?:([-/])(\d{2}|\d{4}))?\b/g;
  if (/\b(19|20)\d{2}\b/.test(oldTitle)) {
    if (shift <= 0) return oldTitle; // same-year renewal: the client sends a title
    return oldTitle.replace(yearRe, (_m, c: string, yy: string, sep?: string, end?: string) => {
      const from = Number(c + yy) + shift;
      if (!sep || !end) return String(from);
      const to = Number(end.length === 2 ? c + end : end) + shift;
      return `${from}${sep}${end.length === 2 ? String(to).slice(2) : to}`;
    });
  }
  const y = Number(newStart.slice(0, 4));
  const fyStart = Number(newStart.slice(5, 7)) >= 4 ? y : y - 1;
  const fy = `${fyStart}-${String(fyStart + 1).slice(2)}`;
  return `${oldTitle.slice(0, 150 - fy.length - 1).trimEnd()} ${fy}`;
}

export async function renewContract(ctx: Ctx, id: number, input: v.ContractRenewInput): Promise<unknown> {
  const sid = societyIdOf(ctx);
  try {
    return await vendorsTx(async t => {
      const old = await lockRow(VendorContract, sid, id, t, contractNotFound, { version: input.version });
      if (old.status !== 'ACTIVE' && old.status !== 'EXPIRED')
        throw invalidState('Only an active or expired contract can be renewed');
      const existing = await VendorContract.findOne({
        where: { previousContractId: old.id },
        attributes: ['id'],
        transaction: t,
      });
      if (existing) throw new ConflictError(ERR.alreadyRenewed, 'This contract already has a renewal');
      if (input.startDate <= old.startDate)
        throw datesError('The renewal must start after the current contract started', 'startDate');
      assertDates(input.startDate, input.endDate);
      const oldInst = old.installmentPaise == null ? null : Number(old.installmentPaise);
      const inst =
        input.installmentPaise ?? (oldInst != null && oldInst <= input.valuePaise ? oldInst : null);
      const row = await VendorContract.create(
        {
          societyId: sid,
          vendorId: old.vendorId,
          contractRef: old.contractRef ?? null,
          title: input.title ?? renewalTitle(old.title, old.startDate, input.startDate),
          contractType: old.contractType,
          scope: old.scope ?? null,
          startDate: input.startDate,
          endDate: input.endDate,
          valuePaise: input.valuePaise,
          gstIncluded: old.gstIncluded,
          billingCycle: old.billingCycle,
          installmentPaise: inst,
          slaResponseHours: old.slaResponseHours ?? null,
          slaResolutionHours: old.slaResolutionHours ?? null,
          visitsPerYear: old.visitsPerYear ?? null,
          penaltyTerms: old.penaltyTerms ?? null,
          reminderDays: old.reminderDays,
          status: 'DRAFT',
          previousContractId: old.id,
          createdBy: userIdOf(ctx),
          updatedBy: userIdOf(ctx),
        },
        { transaction: t },
      );
      await auditVendors(ctx, t, {
        action: AUDIT.contractRenewalCreated,
        entityType: ENTITY.contract,
        entityId: row.id,
        entityLabel: row.title,
        after: { ...auditRow(row) },
      });
      return { ...(await detailDto(row, todayOf(ctx), t)), warnings: [] as Warning[] };
    });
  } catch (err) {
    if (err instanceof UniqueConstraintError)
      throw new ConflictError(ERR.alreadyRenewed, 'This contract already has a renewal');
    throw err;
  }
}

export async function deleteContract(ctx: Ctx, id: number, version: number): Promise<void> {
  const sid = societyIdOf(ctx);
  await vendorsTx(async t => {
    const row = await lockRow(VendorContract, sid, id, t, contractNotFound);
    checkVersion(row, version);
    if (row.status !== 'DRAFT') throw invalidState('Only a draft contract can be deleted');
    const before = auditRow(row);
    // the FK is RESTRICT: free the covered assets first (soft-deleted ones too)
    await Asset.update({ amcContractId: null, version: assetBump() }, {
      where: { societyId: sid, amcContractId: row.id },
      transaction: t,
      paranoid: false,
    } as never);
    const files = vendorsPorts().files;
    const hasFiles = files.list('vendor_contract', row.id).length > 0;
    await row.destroy({ transaction: t });
    if (hasFiles) t.afterCommit(() => files.unlink('vendor_contract', id));
    await auditVendors(ctx, t, {
      action: AUDIT.contractDeleted,
      entityType: ENTITY.contract,
      entityId: id,
      entityLabel: row.title,
      before,
    });
  });
}
