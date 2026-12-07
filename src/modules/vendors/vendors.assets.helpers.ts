import { randomBytes } from 'node:crypto';
import { Op, type Transaction } from 'sequelize';
import { LocationNode, SocietyStaff, Unit, User, Vendor, VendorContract } from '../../models';
import { addHours, now } from '../../lib/clock';
import type { Ctx } from '../../types/context';
import { units } from '../society-setup/society-setup.public';
import { staffDirectory } from '../staff/staff.public';
import { isFeatureOn } from '../subscriptions/entitlements.service';
import { ENT, ERR, LIMITS, QR_BASE_URL, type AssigneeType } from './vendors.constants';
import { vendorsPorts, type VendorsFileOwner } from './vendors.ports';
import {
  checklistTemplateNotFound,
  contractNotFound,
  locationNotFound,
  staffNotFound,
  unitNotFound,
  unprocessable,
  vendorNotFound,
} from './vendors.shared';

/**
 * Part 21.4 helpers shared by assets, schedules and work orders: references embedded in responses (README 3), location labels, files, QR tokens,
 * the assignee rule (BR-21-58) and the checklist template check.
 */

// ------------------------------------------------------------------ small conversions
export const ymdOf = (d: Date | string | null | undefined): string | null =>
  d == null ? null : typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10);
export const iso = (d: Date | string | null | undefined): string | null =>
  d == null ? null : (d instanceof Date ? d : new Date(d)).toISOString();
export const num = (v: unknown): number | null => (v == null ? null : Number(v));
export const qrUrlOf = (token: string): string => `${QR_BASE_URL}${token}`;
const QR_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
/** BR-21-50: 16 characters `[A-Za-z0-9]` from a CSPRNG (rejection sampling, no modulo bias). */
export function newQrToken(): string {
  let out = '';
  while (out.length < LIMITS.qrTokenLength) {
    for (const b of randomBytes(32)) {
      if (b < 248 && out.length < LIMITS.qrTokenLength) out += QR_ALPHABET[b % 62];
    }
  }
  return out;
}
export const QR_TOKEN_RE = /^[A-Za-z0-9]{16}$/;

// ------------------------------------------------------------------ references
export type VendorRef = { id: number; vendorCode: string; legalName: string; tradeName: string | null };
export type UserRef = { id: number; name: string };
export type AssetRef = { id: number; assetCode: string; name: string };
export const vendorRef = (v: Vendor | null | undefined): VendorRef | null =>
  v ? { id: v.id, vendorCode: v.vendorCode, legalName: v.legalName, tradeName: v.tradeName ?? null } : null;
export const vendorName = (v: { tradeName?: string | null; legalName: string }): string =>
  v.tradeName || v.legalName;

export async function vendorRefs(
  societyId: number,
  ids: (number | null | undefined)[],
): Promise<Map<number, Vendor>> {
  const want = [...new Set(ids.filter((x): x is number => x != null))];
  if (!want.length) return new Map();
  const rows = await Vendor.findAll({ where: { societyId, id: { [Op.in]: want } }, paranoid: false });
  return new Map(rows.map(r => [r.id, r]));
}
export async function userRefs(ids: (number | null | undefined)[]): Promise<Map<number, UserRef>> {
  const want = [...new Set(ids.filter((x): x is number => x != null))];
  if (!want.length) return new Map();
  const rows = await User.findAll({ where: { id: { [Op.in]: want } }, attributes: ['id', 'name'] });
  return new Map(rows.map(r => [r.id!, { id: r.id!, name: r.name ?? 'User' }]));
}
export async function staffNames(
  societyId: number,
  ids: (number | null | undefined)[],
): Promise<Map<number, string>> {
  const want = [...new Set(ids.filter((x): x is number => x != null))];
  if (!want.length) return new Map();
  const rows = await SocietyStaff.findAll({
    where: { societyId, id: { [Op.in]: want } },
    attributes: ['id', 'name'],
    paranoid: false,
  });
  return new Map(rows.map(r => [r.id, r.name]));
}
/** `assignee: { type, id, name } | null` of schedules and work orders. */
export async function assigneeRefs(
  societyId: number,
  rows: { assigneeType: AssigneeType; assigneeStaffId: number | null; assigneeVendorId: number | null }[],
): Promise<(r: (typeof rows)[number]) => { type: AssigneeType; id: number; name: string } | null> {
  const staff = await staffNames(
    societyId,
    rows.map(r => r.assigneeStaffId),
  );
  const vendors = await vendorRefs(
    societyId,
    rows.map(r => r.assigneeVendorId),
  );
  return r => {
    if (r.assigneeType === 'STAFF' && r.assigneeStaffId)
      return { type: 'STAFF', id: r.assigneeStaffId, name: staff.get(r.assigneeStaffId) ?? 'Staff member' };
    if (r.assigneeType === 'VENDOR' && r.assigneeVendorId) {
      const v = vendors.get(r.assigneeVendorId);
      return { type: 'VENDOR', id: r.assigneeVendorId, name: v ? vendorName(v) : 'Vendor' };
    }
    return null;
  };
}

// ------------------------------------------------------------------ locations and units
/** `Tower A › Ground floor › Lift lobby` for each node (two queries, like module 08's `pathLabels`). */
export async function locationLabels(
  societyId: number,
  ids: (number | null | undefined)[],
): Promise<Map<number, string>> {
  const want = [...new Set(ids.filter((x): x is number => x != null))];
  if (!want.length) return new Map();
  const nodes = await LocationNode.findAll({
    where: { societyId, id: { [Op.in]: want } },
    attributes: ['id', 'path'],
  });
  const parts = new Set<number>();
  for (const n of nodes) for (const p of n.path.split('/').filter(Boolean)) parts.add(Number(p));
  const named = parts.size
    ? await LocationNode.findAll({
        where: { societyId, id: { [Op.in]: [...parts] } },
        attributes: ['id', 'name'],
      })
    : [];
  const name = new Map(named.map(r => [r.id, r.name]));
  return new Map(
    nodes.map(n => [
      n.id,
      n.path
        .split('/')
        .filter(Boolean)
        .map(p => name.get(Number(p)) ?? '?')
        .join(' › '),
    ]),
  );
}
/** BR-21-46: an ACTIVE location node of the society, else `404 LOCATION_NOT_FOUND`. */
export async function assertLocation(
  societyId: number,
  nodeId: number,
  t?: Transaction,
): Promise<LocationNode> {
  const n = await LocationNode.findOne({
    where: { id: nodeId, societyId, status: 'ACTIVE' },
    transaction: t,
  });
  if (!n) throw locationNotFound();
  return n;
}
/** 8.7.2: module 08 `units.get`, ACTIVE, else `404 UNIT_NOT_FOUND`. */
export async function assertUnit(
  societyId: number,
  unitId: number,
  t?: Transaction,
): Promise<{ id: number; label: string }> {
  const u = await units.get(societyId, unitId, t);
  if (!u || u.status !== 'ACTIVE') throw unitNotFound();
  return { id: u.id, label: u.label };
}
export async function unitLabels(
  societyId: number,
  ids: (number | null | undefined)[],
): Promise<Map<number, string>> {
  const want = [...new Set(ids.filter((x): x is number => x != null))];
  if (!want.length) return new Map();
  const out = new Map<number, string>();
  const rows = await Unit.findAll({ where: { societyId, id: { [Op.in]: want } }, attributes: ['id'] });
  for (const r of rows) {
    const u = await units.get(societyId, r.id);
    if (u) out.set(r.id, u.label);
  }
  return out;
}

// ------------------------------------------------------------------ files
export type FileRef = {
  id: number;
  name: string;
  contentType: string;
  url: string | null;
  expiresAt: string | null;
};
/** README 3.9: `FileRef[]` with a 15-minute inline URL (null when the file is not CLEAN). */
export async function fileRefs(owner: VendorsFileOwner, ownerId: number): Promise<FileRef[]> {
  const files = vendorsPorts().files;
  const ids = files.list(owner, ownerId);
  if (!ids.length) return [];
  const meta = await files.meta(ids);
  const out: FileRef[] = [];
  for (const m of meta) {
    const u = m.status === 'CLEAN' ? await files.downloadUrl(m.id, 15, 'inline') : null;
    out.push({
      id: m.id,
      name: m.name,
      contentType: m.contentType,
      url: u?.url ?? null,
      expiresAt: iso(u?.expiresAt),
    });
  }
  return out;
}

// ------------------------------------------------------------------ checklist template (module 28 port)
export async function assertChecklistTemplate(societyId: number, templateId: number): Promise<void> {
  const tpl = await vendorsPorts().checklists.getTemplate(societyId, templateId);
  if (!tpl || !tpl.active) throw checklistTemplateNotFound();
}

// ------------------------------------------------------------------ BR-21-58 assignee
export interface AssigneeInput {
  assigneeType: AssigneeType;
  assigneeStaffId?: number | null;
  assigneeVendorId?: number | null;
  vendorContractId?: number | null;
}
export interface ResolvedAssignee {
  assigneeType: AssigneeType;
  assigneeStaffId: number | null;
  assigneeVendorId: number | null;
  assigneeUserId: number | null;
  vendorContractId: number | null;
  /** Display name (notifications, create response). */
  name: string | null;
}
/**
 * BR-21-58: STAFF → module 20 `staffDirectory.getSummary` ACTIVE; VENDOR → vendor ACTIVE; else `422 ASSIGNEE_NOT_ELIGIBLE` (unknown id → 404).
 * `vendorContractId` (optional) must be an ACTIVE contract of that vendor (`422 CONTRACT_NOT_ACTIVE`, unknown → `404 CONTRACT_NOT_FOUND`).
 * The vendor row is read, not locked (vendor locks are taken only where a vendor column changes: BR-21-14 rating).
 */
export async function resolveAssignee(
  societyId: number,
  a: AssigneeInput,
  t?: Transaction,
  o: { contractMustBeActive?: boolean } = {},
): Promise<ResolvedAssignee> {
  const none: ResolvedAssignee = {
    assigneeType: 'UNASSIGNED',
    assigneeStaffId: null,
    assigneeVendorId: null,
    assigneeUserId: null,
    vendorContractId: null,
    name: null,
  };
  if (a.assigneeType === 'UNASSIGNED') return none;
  if (a.assigneeType === 'STAFF') {
    if (!a.assigneeStaffId)
      throw unprocessable(ERR.validationFailed, 'Choose a staff member', 'assigneeStaffId');
    const s = await staffDirectory.getSummary(societyId, a.assigneeStaffId);
    if (!s) throw staffNotFound();
    if (s.status !== 'ACTIVE')
      throw unprocessable(ERR.assigneeNotEligible, 'This staff member is not active', 'assigneeStaffId');
    return {
      ...none,
      assigneeType: 'STAFF',
      assigneeStaffId: s.id,
      assigneeUserId: s.userId ?? null,
      name: s.name,
    };
  }
  if (!a.assigneeVendorId) throw unprocessable(ERR.validationFailed, 'Choose a vendor', 'assigneeVendorId');
  const v = await Vendor.findOne({ where: { id: a.assigneeVendorId, societyId }, transaction: t });
  if (!v) throw vendorNotFound();
  if (v.status !== 'ACTIVE')
    throw unprocessable(ERR.assigneeNotEligible, 'This vendor is not active', 'assigneeVendorId');
  let contractId: number | null = null;
  if (a.vendorContractId) {
    const c = await VendorContract.findOne({ where: { id: a.vendorContractId, societyId }, transaction: t });
    if (!c || c.vendorId !== v.id) throw contractNotFound();
    if (o.contractMustBeActive !== false && c.status !== 'ACTIVE')
      throw unprocessable(ERR.contractNotActive, 'The contract is not active', 'vendorContractId');
    contractId = c.id;
  }
  return {
    ...none,
    assigneeType: 'VENDOR',
    assigneeVendorId: v.id,
    assigneeUserId: v.portalStatus === 'ENABLED' ? (v.portalUserId ?? null) : null,
    vendorContractId: contractId,
    name: vendorName(v),
  };
}
/**
 * BR-21-58 SLA: with a vendor and an ACTIVE contract of that vendor that has `slaResponseHours` (the work order's contract, else the asset's AMC
 * when it belongs to that vendor), `responseDueAt` = assignment time + those hours; only with `procurement.sla_tracking`.
 */
export async function responseDueAt(
  societyId: number,
  a: { assigneeVendorId: number | null; vendorContractId: number | null; amcContractId?: number | null },
  at: Date,
  t?: Transaction,
): Promise<Date | null> {
  if (!a.assigneeVendorId) return null;
  if (!(await isFeatureOn(societyId, ENT.sla as never))) return null;
  for (const cid of [a.vendorContractId, a.amcContractId]) {
    if (!cid) continue;
    const c = await VendorContract.findOne({ where: { id: cid, societyId }, transaction: t });
    if (c && c.vendorId === a.assigneeVendorId && c.status === 'ACTIVE' && c.slaResponseHours)
      return addHours(at, c.slaResponseHours);
  }
  return null;
}
export const nowDate = (): Date => now();
export type { Ctx };
