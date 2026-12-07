import { Op, QueryTypes, UniqueConstraintError, type Transaction } from 'sequelize';
import {
  Asset,
  MaintenanceSchedule,
  PurchaseOrder,
  UtilityMeter,
  Vendor,
  VendorContract,
  WorkOrder,
  sequelize,
} from '../../models';
import { enqueue } from '../../lib/queue';
import { kv } from '../../lib/kv';
import { now } from '../../lib/clock';
import { usersWithPermission } from '../access-control/access-control.public';
import { notify } from '../communication/communication.public';
import type { FeatureKey } from '../subscriptions/subscriptions.catalogue';
import { assertFeature, isFeatureOn } from '../subscriptions/entitlements.service';
import type { Ctx } from '../../types/context';
import { ConflictError, NotFoundError, ValidationError } from '../../utils/errors';
import {
  ASSET_CATEGORY_PREFIX,
  ASSET_ENDED,
  AUDIT,
  CRITICAL_ASSET_CATEGORIES,
  ENT,
  ENTITY,
  ERR,
  FILE_PURPOSE,
  JOBS,
  LIMITS,
  NOTIFY,
  PERM,
  STATUTORY_LABEL,
  VENDORS_QUEUE,
  WORK_ORDER_OPEN,
  jobIdQrSheet,
  type AssetCategory,
  type AssetStatus,
  type StatutoryType,
} from './vendors.constants';
import { bookValue } from './vendors.money';
import { vendorsPorts } from './vendors.ports';
import {
  assetNotFound,
  auditVendors,
  contractNotFound,
  invalidState,
  lockRow,
  notifyAfterCommit,
  purchaseOrderNotFound,
  selectRows,
  snapshot,
  societyIdOf,
  todayOf,
  unprocessable,
  userIdOf,
  vendorNotFound,
  vendorsTx,
} from './vendors.shared';
import { assertTransition } from './vendors.state';
import { addDaysYmd, daysBetween } from './vendors.time';
import type { Paged } from './vendors.types';
import type * as v from './vendors.assets.validation';
import {
  assertLocation,
  fileRefs,
  iso,
  locationLabels,
  newQrToken,
  QR_TOKEN_RE,
  qrUrlOf,
  vendorRef,
  ymdOf,
} from './vendors.assets.helpers';

/** Part 21.4: assets and QR tags (8.5). Response shapes: README 3.5. */

const OPEN_WO = WORK_ORDER_OPEN as readonly string[];
const featureKey = (k: string) => k as FeatureKey;

// ------------------------------------------------------------------ shapes
type AmcRow = { contractId: number; vendorName: string; endDate: string; status: string } | null;
interface ListRow {
  id: number;
  assetCode: string;
  name: string;
  category: string;
  status: AssetStatus;
  locationNodeId: number | null;
  locationText: string | null;
  isCritical: number | boolean;
  warrantyUntil: string | Date | null;
  statutoryType: StatutoryType;
  statutoryValidUntil: string | Date | null;
  complianceItemId: number | null;
  amcContractId: number | null;
  amcEndDate: string | Date | null;
  amcStatus: string | null;
  amcVendorLegal: string | null;
  amcVendorTrade: string | null;
  openWorkOrders: number | string;
}
const LIST_SELECT = `
  SELECT a.id, a.assetCode, a.name, a.category, a.status, a.locationNodeId, a.locationText, a.isCritical, a.warrantyUntil,
         a.statutoryType, a.statutoryValidUntil, a.complianceItemId, a.amcContractId,
         c.endDate AS amcEndDate, c.status AS amcStatus, v.legalName AS amcVendorLegal, v.tradeName AS amcVendorTrade,
         (SELECT COUNT(*) FROM work_orders w WHERE w.societyId = a.societyId AND w.assetId = a.id AND w.status IN (:openWo)) AS openWorkOrders
    FROM assets a
    LEFT JOIN vendor_contracts c ON c.id = a.amcContractId AND c.societyId = a.societyId
    LEFT JOIN vendors v ON v.id = c.vendorId`;

const statutoryOf = (
  r: { statutoryType: StatutoryType; statutoryValidUntil: string | Date | null },
  today: string,
) => {
  if (r.statutoryType === 'NONE' || !r.statutoryValidUntil) return null;
  const validUntil = ymdOf(r.statutoryValidUntil)!;
  return { type: r.statutoryType, validUntil, daysLeft: daysBetween(today, validUntil) };
};
const amcOf = (r: ListRow): AmcRow =>
  r.amcContractId
    ? {
        contractId: r.amcContractId,
        vendorName: r.amcVendorTrade || r.amcVendorLegal || '',
        endDate: ymdOf(r.amcEndDate)!,
        status: r.amcStatus ?? 'DRAFT',
      }
    : null;
function listItem(r: ListRow, labels: Map<number, string>, today: string) {
  return {
    id: r.id,
    assetCode: r.assetCode,
    name: r.name,
    category: r.category,
    status: r.status,
    locationLabel: (r.locationNodeId ? labels.get(r.locationNodeId) : null) ?? r.locationText ?? null,
    isCritical: !!r.isCritical,
    amc: amcOf(r),
    warrantyUntil: ymdOf(r.warrantyUntil),
    statutory: statutoryOf(r, today),
    openWorkOrders: Number(r.openWorkOrders),
  };
}
const SORT: Record<string, string[]> = {
  assetCode: ['a.category', 'a.codeSeq'],
  name: ['a.name'],
  status: ['a.status'],
  warrantyUntil: ['a.warrantyUntil'],
  statutoryValidUntil: ['a.statutoryValidUntil'],
  createdAt: ['a.createdAt'],
};

// ------------------------------------------------------------------ 8.5.1 list
export async function listAssets(ctx: Ctx, q: v.AssetListQuery): Promise<Paged<unknown>> {
  const societyId = societyIdOf(ctx);
  const today = todayOf(ctx);
  const where: string[] = ['a.societyId = :societyId', 'a.deletedAt IS NULL'];
  const rep: Record<string, unknown> = { societyId, openWo: OPEN_WO };
  if (q.q) {
    where.push('(a.assetCode LIKE :q OR a.name LIKE :q OR a.serialNo LIKE :q)');
    rep.q = `%${q.q.replace(/[%_\\]/g, m => `\\${m}`)}%`;
  }
  if (q.category) {
    where.push('a.category = :category');
    rep.category = q.category;
  }
  if (q.status?.length) {
    where.push('a.status IN (:status)');
    rep.status = q.status;
  }
  if (q.locationNodeId) {
    const [node] = await selectRows<{ path: string }>(
      'SELECT path FROM location_nodes WHERE id = :id AND societyId = :societyId',
      { id: q.locationNodeId, societyId },
    );
    if (!node) return { data: [], pagination: { page: q.page, limit: q.limit, total: 0, totalPages: 0 } };
    where.push(
      'a.locationNodeId IN (SELECT id FROM location_nodes WHERE societyId = :societyId AND path LIKE :path)',
    );
    rep.path = `${node.path}%`;
  }
  if (q.isCritical !== undefined) {
    where.push('a.isCritical = :isCritical');
    rep.isCritical = q.isCritical ? 1 : 0;
  }
  if (q.amcStatus) {
    if (q.amcStatus === 'NONE') where.push("(a.amcContractId IS NULL OR c.status = 'DRAFT')");
    else if (q.amcStatus === 'EXPIRED') where.push("c.status IN ('EXPIRED','RENEWED')");
    else {
      where.push('c.status = :amcStatus');
      rep.amcStatus = q.amcStatus;
    }
  }
  if (q.warrantyExpiringWithinDays) {
    where.push('a.warrantyUntil BETWEEN :today AND :warrantyTo');
    rep.today = today;
    rep.warrantyTo = addDaysYmd(today, q.warrantyExpiringWithinDays);
  }
  if (q.statutoryDueWithinDays) {
    where.push("a.statutoryType <> 'NONE' AND a.statutoryValidUntil <= :statutoryTo");
    rep.statutoryTo = addDaysYmd(today, q.statutoryDueWithinDays);
  }
  const dir = q.sortOrder === 'desc' ? 'DESC' : 'ASC';
  const order = SORT[q.sortBy ?? 'assetCode']!.map(c => `${c} ${dir}`).join(', ');
  const whereSql = where.join(' AND ');
  const [count] = await selectRows<{ n: number }>(
    `SELECT COUNT(*) AS n FROM assets a LEFT JOIN vendor_contracts c ON c.id = a.amcContractId AND c.societyId = a.societyId WHERE ${whereSql}`,
    rep,
  );
  const rows = await selectRows<ListRow>(
    `${LIST_SELECT} WHERE ${whereSql} ORDER BY ${order}, a.id ${dir} LIMIT :limit OFFSET :offset`,
    { ...rep, limit: q.limit, offset: (q.page - 1) * q.limit },
  );
  const labels = await locationLabels(
    societyId,
    rows.map(r => r.locationNodeId),
  );
  const total = Number(count?.n ?? 0);
  return {
    data: rows.map(r => listItem(r, labels, today)),
    pagination: { page: q.page, limit: q.limit, total, totalPages: Math.ceil(total / q.limit) },
  };
}

async function listRowOf(
  societyId: number,
  where: string,
  rep: Record<string, unknown>,
): Promise<ListRow | null> {
  const [row] = await selectRows<ListRow>(
    `${LIST_SELECT} WHERE a.societyId = :societyId AND a.deletedAt IS NULL AND ${where} LIMIT 1`,
    { ...rep, societyId, openWo: OPEN_WO },
  );
  return row ?? null;
}

// ------------------------------------------------------------------ 8.5.1 detail
export async function assetDetail(ctx: Ctx, id: number): Promise<unknown> {
  const societyId = societyIdOf(ctx);
  const a = await Asset.findOne({ where: { id, societyId } });
  if (!a) throw assetNotFound();
  return detailOf(ctx, a);
}
async function detailOf(ctx: Ctx, a: Asset) {
  const societyId = societyIdOf(ctx);
  const today = todayOf(ctx);
  const row = (await listRowOf(societyId, 'a.id = :id', { id: a.id }))!;
  const labels = await locationLabels(societyId, [a.locationNodeId]);
  const [parent, supplier, po, components, schedules, recent, meters, media] = await Promise.all([
    a.parentAssetId ? Asset.findOne({ where: { id: a.parentAssetId, societyId }, paranoid: false }) : null,
    a.supplierVendorId
      ? Vendor.findOne({ where: { id: a.supplierVendorId, societyId }, paranoid: false })
      : null,
    a.purchaseOrderId ? PurchaseOrder.findOne({ where: { id: a.purchaseOrderId, societyId } }) : null,
    Asset.findAll({ where: { societyId, parentAssetId: a.id }, order: [['assetCode', 'ASC']] }),
    MaintenanceSchedule.findAll({
      where: { societyId, assetId: a.id },
      order: [
        ['status', 'ASC'],
        ['nextDueDate', 'ASC'],
        ['id', 'ASC'],
      ],
    }),
    WorkOrder.findAll({
      where: { societyId, assetId: a.id },
      order: [
        ['createdAt', 'DESC'],
        ['id', 'DESC'],
      ],
      limit: 10,
    }),
    UtilityMeter.findAll({ where: { societyId, assetId: a.id }, order: [['meterCode', 'ASC']] }),
    fileRefs('asset', a.id),
  ]);
  const plain = a.get({ plain: true }) as unknown as Record<string, unknown>;
  delete plain.deletedAt;
  const locationLabel = (a.locationNodeId ? labels.get(a.locationNodeId) : null) ?? a.locationText ?? null;
  const statutory = statutoryOf(a, today);
  const n = (x: unknown) => (x == null ? null : Number(x));
  return {
    ...plain,
    purchaseCostPaise: n(plain.purchaseCostPaise),
    salvageValuePaise: n(plain.salvageValuePaise),
    disposalValuePaise: n(plain.disposalValuePaise),
    costToDatePaise: Number(plain.costToDatePaise ?? 0),
    isCritical: !!a.isCritical,
    location: a.locationNodeId ? { id: a.locationNodeId, label: labels.get(a.locationNodeId) ?? '' } : null,
    locationLabel,
    parent: parent ? { id: parent.id, assetCode: parent.assetCode, name: parent.name } : null,
    supplier: vendorRef(supplier),
    purchaseOrder: po ? { id: po.id, poNumber: po.poNumber ?? null } : null,
    amc: amcOf(row),
    statutory: statutory ? { ...statutory, complianceItemId: a.complianceItemId ?? null } : null,
    bookValuePaise: bookValue({
      method: a.depreciationMethod,
      costPaise: n(a.purchaseCostPaise),
      salvagePaise: n(a.salvageValuePaise),
      usefulLifeYears: a.usefulLifeYears ?? null,
      wdvRatePct: a.wdvRatePct ?? null,
      daysSincePurchase: a.purchaseDate ? daysBetween(ymdOf(a.purchaseDate)!, today) : null,
    }),
    openWorkOrders: Number(row.openWorkOrders),
    components: components.map(c => ({ id: c.id, assetCode: c.assetCode, name: c.name })),
    schedules: schedules.map(s => ({
      id: s.id,
      title: s.title,
      nextDueDate: ymdOf(s.nextDueDate),
      status: s.status,
    })),
    recentWorkOrders: recent.map(w => ({
      id: w.id,
      workOrderNo: w.workOrderNo,
      title: w.title,
      status: w.status,
      completedAt: iso(w.completedAt),
    })),
    meters: meters.map(m => ({ id: m.id, meterCode: m.meterCode, meterType: m.meterType })),
    media,
    qrUrl: qrUrlOf(a.qrToken),
    version: a.version,
  };
}

// ------------------------------------------------------------------ create / patch helpers
const bad = (field: string, message: string) => new ValidationError([{ field, message }]);

/** BR-21-46: parent live in the society (`404 ASSET_NOT_FOUND`), no cycle, depth at most 3 (`422 INVALID_PARENT_ASSET`). */
async function checkParent(
  societyId: number,
  parentId: number,
  selfId: number | null,
  t: Transaction,
): Promise<void> {
  const invalid = () =>
    unprocessable(ERR.invalidParentAsset, 'This parent asset cannot be used', 'parentAssetId');
  if (selfId && parentId === selfId) throw invalid();
  let depth = 0;
  let cur: number | null = parentId;
  const seen = new Set<number>();
  while (cur) {
    if (seen.has(cur) || (selfId && cur === selfId)) throw invalid();
    seen.add(cur);
    const p: Asset | null = await Asset.findOne({ where: { id: cur, societyId }, transaction: t });
    if (!p) {
      if (cur === parentId) throw assetNotFound();
      throw invalid();
    }
    if (cur === parentId && ASSET_ENDED.includes(p.status)) throw invalid();
    depth += 1;
    cur = p.parentAssetId ?? null;
  }
  let height = 1;
  if (selfId) {
    let level = [selfId];
    while (level.length) {
      const kids = await Asset.findAll({
        where: { societyId, parentAssetId: { [Op.in]: level } },
        attributes: ['id'],
        transaction: t,
      });
      if (!kids.length) break;
      height += 1;
      level = kids.map(k => k.id);
    }
  }
  if (depth + height > LIMITS.assetParentDepth) throw invalid();
}
async function checkRefs(
  societyId: number,
  i: { supplierVendorId?: number | null; purchaseOrderId?: number | null; amcContractId?: number | null },
  t: Transaction,
): Promise<void> {
  if (
    i.supplierVendorId &&
    !(await Vendor.findOne({ where: { id: i.supplierVendorId, societyId }, transaction: t }))
  )
    throw vendorNotFound();
  if (
    i.purchaseOrderId &&
    !(await PurchaseOrder.findOne({ where: { id: i.purchaseOrderId, societyId }, transaction: t }))
  )
    throw purchaseOrderNotFound();
  if (i.amcContractId) {
    const c = await VendorContract.findOne({ where: { id: i.amcContractId, societyId }, transaction: t });
    if (!c) throw contractNotFound();
    if (c.status !== 'DRAFT' && c.status !== 'ACTIVE')
      throw unprocessable(ERR.contractNotActive, 'Link a draft or active contract', 'amcContractId');
  }
}
function checkDates(today: string, i: { installDate?: string | null; purchaseDate?: string | null }) {
  if (i.installDate && i.installDate > today) throw bad('installDate', 'Cannot be in the future');
  if (i.purchaseDate && i.purchaseDate > today) throw bad('purchaseDate', 'Cannot be in the future');
}
interface Merged {
  purchaseCostPaise: number | null;
  salvageValuePaise: number | null;
  depreciationMethod: string;
  usefulLifeYears: number | null;
  wdvRatePct: string | null;
  statutoryType: string;
  statutoryValidUntil: string | null;
  locationNodeId: number | null;
  locationText: string | null;
  installDate: string | null;
  warrantyUntil: string | null;
}
/** Merged consistency (a PATCH may send one field of a group). */
function checkMerged(a: Merged) {
  if (!a.locationNodeId && !a.locationText)
    throw bad('locationNodeId', 'Choose a location or describe where the asset is');
  if (a.depreciationMethod === 'SLM' && a.usefulLifeYears == null)
    throw bad('usefulLifeYears', 'Required for SLM');
  if (a.depreciationMethod === 'WDV' && a.wdvRatePct == null) throw bad('wdvRatePct', 'Required for WDV');
  if (a.salvageValuePaise != null && a.purchaseCostPaise != null && a.salvageValuePaise > a.purchaseCostPaise)
    throw bad('salvageValuePaise', 'Must not exceed the purchase cost');
  if (a.statutoryType !== 'NONE' && !a.statutoryValidUntil)
    throw bad('statutoryValidUntil', 'Required with a statutory type');
  if (a.installDate && a.warrantyUntil && a.warrantyUntil < a.installDate)
    throw bad('warrantyUntil', 'Must be on or after the install date');
}
/** BR-21-51: create or update (type ≠ NONE) or close (NONE, retired, deleted) the module 23 item through the port. */
async function syncStatutory(
  ctx: Ctx,
  a: Asset,
  t: Transaction,
  closeReason = 'Statutory type removed',
): Promise<void> {
  const port = vendorsPorts().compliance;
  if (a.statutoryType === 'NONE' || ASSET_ENDED.includes(a.status)) {
    if (a.complianceItemId) {
      await port.closeForAsset(
        ctx,
        { assetId: a.id, complianceItemId: a.complianceItemId, reason: closeReason },
        t,
      );
      a.complianceItemId = null;
    }
    return;
  }
  const out = await port.upsertForAsset(
    ctx,
    {
      assetId: a.id,
      assetCode: a.assetCode,
      type: a.statutoryType as Exclude<StatutoryType, 'NONE'>,
      title: `${a.name} · ${STATUTORY_LABEL[a.statutoryType as StatutoryType]}`,
      validUntil: ymdOf(a.statutoryValidUntil)!,
      certificateNo: a.statutoryCertificateNo ?? null,
      authority: a.statutoryAuthority ?? null,
    },
    t,
  );
  a.complianceItemId = out?.complianceItemId ?? null;
}
function writeResponse(a: Asset, locationLabel: string | null) {
  return {
    id: a.id,
    assetCode: a.assetCode,
    name: a.name,
    category: a.category,
    status: a.status,
    locationLabel,
    isCritical: !!a.isCritical,
    qrUrl: qrUrlOf(a.qrToken),
    statutory:
      a.statutoryType !== 'NONE'
        ? {
            type: a.statutoryType,
            validUntil: ymdOf(a.statutoryValidUntil),
            complianceItemId: a.complianceItemId ?? null,
          }
        : null,
    complianceItemId: a.complianceItemId ?? null,
    version: a.version,
    warnings: [] as unknown[],
  };
}
async function labelOf(societyId: number, a: Asset): Promise<string | null> {
  if (!a.locationNodeId) return a.locationText ?? null;
  return (
    (await locationLabels(societyId, [a.locationNodeId])).get(a.locationNodeId) ?? a.locationText ?? null
  );
}

// ------------------------------------------------------------------ 8.5.2 create
export async function createAsset(ctx: Ctx, input: v.AssetCreateInput): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await createOnce(ctx, input);
    } catch (err) {
      // BR-21-45: two creates at the same moment take the same codeSeq; retry with the next number
      if (err instanceof UniqueConstraintError && attempt < 2) continue;
      throw err;
    }
  }
}
async function createOnce(ctx: Ctx, input: v.AssetCreateInput) {
  const societyId = societyIdOf(ctx);
  const today = todayOf(ctx);
  const category = input.category as AssetCategory;
  checkDates(today, input);
  const merged: Merged = {
    purchaseCostPaise: input.purchaseCostPaise ?? null,
    salvageValuePaise: input.salvageValuePaise ?? null,
    depreciationMethod: input.depreciationMethod,
    usefulLifeYears: input.usefulLifeYears ?? null,
    wdvRatePct: input.wdvRatePct ?? null,
    statutoryType: input.statutoryType,
    statutoryValidUntil: input.statutoryValidUntil ?? null,
    locationNodeId: input.locationNodeId ?? null,
    locationText: input.locationText ?? null,
    installDate: input.installDate ?? null,
    warrantyUntil: input.warrantyUntil ?? null,
  };
  checkMerged(merged);
  const a = await vendorsTx(async t => {
    if (input.locationNodeId) await assertLocation(societyId, input.locationNodeId, t);
    if (input.parentAssetId) await checkParent(societyId, input.parentAssetId, null, t);
    await checkRefs(societyId, input, t);
    // BR-21-45: deleted rows count too (codes are never reused)
    const [seq] = await sequelize.query<{ n: number }>(
      'SELECT COALESCE(MAX(codeSeq), 0) + 1 AS n FROM assets WHERE societyId = :societyId AND category = :category',
      { replacements: { societyId, category }, type: QueryTypes.SELECT, transaction: t },
    );
    const codeSeq = Number(seq?.n ?? 1);
    const row = await Asset.create(
      {
        ...merged,
        societyId,
        category,
        codeSeq,
        assetCode: `${ASSET_CATEGORY_PREFIX[category]}-${String(codeSeq).padStart(3, '0')}`,
        name: input.name,
        description: input.description ?? null,
        parentAssetId: input.parentAssetId ?? null,
        make: input.make ?? null,
        model: input.model ?? null,
        serialNo: input.serialNo ?? null,
        capacityText: input.capacityText ?? null,
        specs: input.specs.length ? input.specs : null,
        purchaseDate: input.purchaseDate ?? null,
        supplierVendorId: input.supplierVendorId ?? null,
        purchaseOrderId: input.purchaseOrderId ?? null,
        amcContractId: input.amcContractId ?? null,
        isCritical: input.isCritical ?? CRITICAL_ASSET_CATEGORIES.includes(category),
        statutoryCertificateNo: input.statutoryCertificateNo ?? null,
        statutoryAuthority: input.statutoryAuthority ?? null,
        qrToken: newQrToken(),
        createdBy: userIdOf(ctx),
        updatedBy: userIdOf(ctx),
      } as never,
      { transaction: t },
    );
    if (row.statutoryType !== 'NONE') {
      await syncStatutory(ctx, row, t);
      await row.save({ transaction: t });
    }
    if (input.fileIds.length)
      await vendorsPorts().files.link(ctx, input.fileIds, 'asset', row.id, FILE_PURPOSE.assetMedia, t);
    await auditVendors(ctx, t, {
      action: AUDIT.assetCreated,
      entityType: ENTITY.asset,
      entityId: row.id,
      entityLabel: row.assetCode,
      after: snapshot(row),
    });
    return row;
  });
  return writeResponse(a, await labelOf(societyId, a));
}

// ------------------------------------------------------------------ 8.5.2 patch
const PATCHABLE = [
  'name',
  'description',
  'locationNodeId',
  'locationText',
  'parentAssetId',
  'make',
  'model',
  'serialNo',
  'capacityText',
  'specs',
  'installDate',
  'purchaseDate',
  'purchaseCostPaise',
  'supplierVendorId',
  'purchaseOrderId',
  'warrantyUntil',
  'amcContractId',
  'isCritical',
  'depreciationMethod',
  'usefulLifeYears',
  'salvageValuePaise',
  'wdvRatePct',
  'statutoryType',
  'statutoryCertificateNo',
  'statutoryAuthority',
  'statutoryValidUntil',
] as const;
export async function patchAsset(ctx: Ctx, id: number, input: v.AssetPatchInput): Promise<unknown> {
  const societyId = societyIdOf(ctx);
  checkDates(todayOf(ctx), input);
  const a = await vendorsTx(async t => {
    const row = await lockRow(Asset, societyId, id, t, assetNotFound, { version: input.version });
    if (row.status === 'DISPOSED') throw invalidState('A disposed asset cannot be edited');
    const before = snapshot(row);
    const raw = input as Record<string, unknown>;
    const changes: Record<string, unknown> = {};
    for (const k of PATCHABLE) if (raw[k] !== undefined) changes[k] = raw[k];
    if (Array.isArray(changes.specs) && !changes.specs.length) changes.specs = null;
    if (changes.locationNodeId && changes.locationNodeId !== row.locationNodeId)
      await assertLocation(societyId, changes.locationNodeId as number, t);
    if (changes.parentAssetId && changes.parentAssetId !== row.parentAssetId)
      await checkParent(societyId, changes.parentAssetId as number, row.id, t);
    const changedRef = (k: 'supplierVendorId' | 'purchaseOrderId' | 'amcContractId') =>
      changes[k] !== undefined && changes[k] !== row[k] ? (changes[k] as number | null) : null;
    await checkRefs(
      societyId,
      {
        supplierVendorId: changedRef('supplierVendorId'),
        purchaseOrderId: changedRef('purchaseOrderId'),
        amcContractId: changedRef('amcContractId'),
      },
      t,
    );
    const statutoryKey = () =>
      [row.statutoryType, row.statutoryCertificateNo, ymdOf(row.statutoryValidUntil), row.name].join('|');
    const statutoryBefore = statutoryKey();
    const warrantyBefore = ymdOf(row.warrantyUntil);
    row.set(changes as never);
    checkMerged({
      purchaseCostPaise: row.purchaseCostPaise == null ? null : Number(row.purchaseCostPaise),
      salvageValuePaise: row.salvageValuePaise == null ? null : Number(row.salvageValuePaise),
      depreciationMethod: row.depreciationMethod,
      usefulLifeYears: row.usefulLifeYears ?? null,
      wdvRatePct: row.wdvRatePct ?? null,
      statutoryType: row.statutoryType,
      statutoryValidUntil: ymdOf(row.statutoryValidUntil),
      locationNodeId: row.locationNodeId ?? null,
      locationText: row.locationText ?? null,
      installDate: ymdOf(row.installDate),
      warrantyUntil: ymdOf(row.warrantyUntil),
    });
    if (ymdOf(row.warrantyUntil) !== warrantyBefore) row.warrantyNotifiedAt = null;
    if (statutoryKey() !== statutoryBefore) await syncStatutory(ctx, row, t);
    if (input.fileIds !== undefined) {
      const files = vendorsPorts().files;
      const current = files.list('asset', row.id);
      const removed = current.filter(f => !input.fileIds!.includes(f));
      if (removed.length) await files.unlink('asset', row.id, removed);
      const added = input.fileIds.filter(f => !current.includes(f));
      if (added.length) await files.link(ctx, added, 'asset', row.id, FILE_PURPOSE.assetMedia, t);
    }
    row.version += 1;
    row.updatedBy = userIdOf(ctx);
    await row.save({ transaction: t });
    await auditVendors(ctx, t, {
      action: AUDIT.assetUpdated,
      entityType: ENTITY.asset,
      entityId: row.id,
      entityLabel: row.assetCode,
      before,
      after: snapshot(row),
    });
    return row;
  });
  return writeResponse(a, await labelOf(societyId, a));
}

// ------------------------------------------------------------------ 8.5.3 delete
export async function deleteAsset(ctx: Ctx, id: number, version: number): Promise<void> {
  const societyId = societyIdOf(ctx);
  await vendorsTx(async t => {
    const row = await lockRow(Asset, societyId, id, t, assetNotFound, { version });
    const [use] = await selectRows<{ wo: number; ms: number; mt: number; ch: number }>(
      `SELECT
         (SELECT COUNT(*) FROM work_orders WHERE societyId = :s AND assetId = :id AND status IN (:openWo)) AS wo,
         (SELECT COUNT(*) FROM maintenance_schedules WHERE societyId = :s AND assetId = :id AND status IN ('ACTIVE','PAUSED')) AS ms,
         (SELECT COUNT(*) FROM utility_meters WHERE societyId = :s AND assetId = :id AND status = 'ACTIVE') AS mt,
         (SELECT COUNT(*) FROM assets WHERE societyId = :s AND parentAssetId = :id AND deletedAt IS NULL) AS ch`,
      { s: societyId, id, openWo: OPEN_WO },
      t,
    );
    if (Number(use?.wo) || Number(use?.ms) || Number(use?.mt) || Number(use?.ch))
      throw new ConflictError(
        ERR.assetInUse,
        'This asset has open work orders, schedules, meters or components',
      );
    const before = snapshot(row);
    if (row.complianceItemId) {
      await vendorsPorts().compliance.closeForAsset(
        ctx,
        { assetId: row.id, complianceItemId: row.complianceItemId, reason: 'Asset deleted' },
        t,
      );
      row.complianceItemId = null;
    }
    row.version += 1;
    row.updatedBy = userIdOf(ctx);
    await row.save({ transaction: t });
    await row.destroy({ transaction: t });
    await auditVendors(ctx, t, {
      action: AUDIT.assetDeleted,
      entityType: ENTITY.asset,
      entityId: row.id,
      entityLabel: row.assetCode,
      before,
    });
  });
}

// ------------------------------------------------------------------ 8.5.3 status
/**
 * Moves a LOCKED asset (6.6, BR-21-47, BR-21-48) inside `t`: breakdown clock, retire side effects (ACTIVE / PAUSED schedules ARCHIVED, statutory
 * item closed), `statusChangedAt`, `version + 1`, audit. Used by the route and by work orders (BREAKDOWN on create, ACTIVE after the last breakdown
 * work order is verified). Returns the downtime minutes added when leaving BREAKDOWN.
 */
export async function moveAssetStatus(
  ctx: Ctx,
  a: Asset,
  to: AssetStatus,
  t: Transaction,
  o: { reason?: string | null; disposalValuePaise?: number | null } = {},
): Promise<number> {
  const from = a.status;
  if (from === to) throw invalidState(`The asset is already ${to}`);
  assertTransition('asset', from, to);
  const at = now();
  const before = snapshot(a);
  let added = 0;
  if (from === 'BREAKDOWN') {
    if (a.breakdownSince)
      added = Math.max(0, Math.ceil((at.getTime() - new Date(a.breakdownSince).getTime()) / 60_000));
    a.totalDowntimeMinutes = (a.totalDowntimeMinutes ?? 0) + added;
    a.breakdownSince = null;
  }
  if (to === 'BREAKDOWN') a.breakdownSince = at;
  if (to === 'RETIRED') {
    a.retiredAt = at;
    a.retireReason = o.reason ?? null;
  }
  if (to === 'DISPOSED') a.disposalValuePaise = o.disposalValuePaise ?? 0;
  a.status = to;
  a.statusChangedAt = at;
  a.version += 1;
  a.updatedBy = userIdOf(ctx);
  if (to === 'RETIRED') {
    const schedules = await MaintenanceSchedule.findAll({
      where: { societyId: a.societyId, assetId: a.id, status: { [Op.in]: ['ACTIVE', 'PAUSED'] } },
      transaction: t,
      lock: t.LOCK.UPDATE,
    });
    for (const s of schedules) await archiveSchedule(ctx, s, `Asset ${a.assetCode} retired`, t);
    await syncStatutory(ctx, a, t, 'Asset retired');
  }
  await a.save({ transaction: t });
  await auditVendors(ctx, t, {
    action: AUDIT.assetStatusChanged,
    entityType: ENTITY.asset,
    entityId: a.id,
    entityLabel: a.assetCode,
    before,
    after: snapshot(a),
    reason: o.reason ?? null,
  });
  return added;
}
/** 6.7 ACTIVE / PAUSED → ARCHIVED of a LOCKED schedule (asset retired, deleted or gone), with its audit row. */
export async function archiveSchedule(
  ctx: Ctx,
  s: MaintenanceSchedule,
  reason: string,
  t: Transaction,
): Promise<void> {
  const before = snapshot(s);
  s.status = 'ARCHIVED';
  s.statusReason = reason.slice(0, 300);
  s.nextDueDate = null;
  s.version += 1;
  s.updatedBy = userIdOf(ctx);
  await s.save({ transaction: t });
  await auditVendors(ctx, t, {
    action: AUDIT.scheduleStatusChanged,
    entityType: ENTITY.schedule,
    entityId: s.id,
    entityLabel: s.title,
    before,
    after: snapshot(s),
    reason: s.statusReason,
  });
}
export async function changeAssetStatus(ctx: Ctx, id: number, input: v.AssetStatusInput): Promise<unknown> {
  const societyId = societyIdOf(ctx);
  if (input.status === 'BREAKDOWN') await assertFeature(ctx, featureKey(ENT.breakdown));
  if (input.status === 'DISPOSED' && input.disposalValuePaise == null)
    throw bad('disposalValuePaise', 'Give the disposal value');
  const a = await vendorsTx(async t => {
    const row = await lockRow(Asset, societyId, id, t, assetNotFound, { version: input.version });
    await moveAssetStatus(ctx, row, input.status, t, {
      reason: input.reason ?? null,
      disposalValuePaise: input.disposalValuePaise ?? null,
    });
    return row;
  });
  return { id: a.id, status: a.status, totalDowntimeMinutes: a.totalDowntimeMinutes, version: a.version };
}

// ------------------------------------------------------------------ 8.5.4 QR
export async function requestQrSheet(ctx: Ctx, input: v.QrTagsInput): Promise<{ jobId: string }> {
  const societyId = societyIdOf(ctx);
  const found = await Asset.count({ where: { societyId, id: { [Op.in]: input.assetIds } } });
  if (found !== input.assetIds.length) throw assetNotFound();
  const jobId = jobIdQrSheet(ctx.requestId);
  await setQrSheetState(jobId, { societyId, userId: userIdOf(ctx), fileId: null, failed: false });
  await enqueue(
    VENDORS_QUEUE,
    JOBS.renderQrSheet,
    {
      societyId,
      requestId: ctx.requestId,
      userId: userIdOf(ctx),
      assetIds: input.assetIds,
      layout: input.layout,
    },
    { jobId },
  );
  return { jobId };
}
// ------------------------------------------------------------------ QR sheet download (README 3.5)
/** What `GET /assets/qr-tags/:jobId/pdf-url` reads: kept in `lib/kv` for a day (Redis when set, memory otherwise). */
interface QrSheetState {
  societyId: number;
  userId: number | null;
  fileId: number | null;
  failed: boolean;
}
const QR_SHEET_TTL_SECONDS = 24 * 3600;
const qrSheetKey = (jobId: string) => `vendors:qr-sheet:${jobId}`;
const setQrSheetState = (jobId: string, st: QrSheetState) =>
  kv().cacheSet(qrSheetKey(jobId), JSON.stringify(st), QR_SHEET_TTL_SECONDS);

/**
 * The QR sheet of a `POST /assets/qr-tags` job, like the PO `pdf-url` (8.3.7): `{ url, expiresAt, fileId }`; `409 PDF_NOT_READY` while
 * the job runs (the UI retries after 3 s); `404 FILE_NOT_FOUND` for an unknown or expired job, another society or user (the PDF is the
 * requester's only), or a job that found no asset.
 */
export async function qrSheetPdfUrl(
  ctx: Ctx,
  jobId: string,
): Promise<{ url: string; expiresAt: Date; fileId: number }> {
  const notFound = () => new NotFoundError(ERR.fileNotFound, 'QR sheet not found');
  const raw = await kv().cacheGet(qrSheetKey(jobId));
  const st = raw ? (JSON.parse(raw) as QrSheetState) : null;
  if (!st || st.societyId !== societyIdOf(ctx) || st.userId !== userIdOf(ctx) || st.failed) throw notFound();
  const notReady = () =>
    new ConflictError(ERR.pdfNotReady, 'The QR sheet is being prepared. Try again in a few seconds.');
  if (!st.fileId) throw notReady();
  const u = await vendorsPorts().files.downloadUrl(st.fileId, 15, 'attachment');
  if (!u) throw notReady();
  return { ...u, fileId: st.fileId };
}

/** `vendors:render-qr-sheet`: the PDF (purpose `EXPORT_FILE`, owned by the requester) and `vendors.qr_sheet_ready` to the requester. */
export async function renderQrSheet(data: {
  societyId: number;
  userId: number | null;
  assetIds: number[];
  layout: string;
  requestId?: string;
}): Promise<{ fileId: number } | null> {
  const jobId = data.requestId ? jobIdQrSheet(data.requestId) : null;
  const state = (fileId: number | null, failed: boolean) =>
    jobId
      ? setQrSheetState(jobId, { societyId: data.societyId, userId: data.userId, fileId, failed })
      : undefined;
  const rows = await Asset.findAll({ where: { societyId: data.societyId, id: { [Op.in]: data.assetIds } } });
  if (!rows.length) {
    await state(null, true);
    return null;
  }
  const byId = new Map(rows.map(r => [r.id, r]));
  const tags = data.assetIds
    .map(id => byId.get(id))
    .filter((r): r is Asset => !!r)
    .map(r => ({ assetCode: r.assetCode, name: r.name, url: qrUrlOf(r.qrToken) }));
  const ports = vendorsPorts();
  const pdf = await ports.renderer.qrSheetPdf({ societyId: data.societyId, layout: data.layout, tags });
  const { fileId } = await ports.files.storeSystemFile({
    societyId: data.societyId,
    purpose: FILE_PURPOSE.export,
    name: `asset-qr-tags-${data.layout}.pdf`,
    content: pdf,
    contentType: 'application/pdf',
    ownerUserId: data.userId,
  });
  await state(fileId, false);
  if (data.userId)
    await notify(NOTIFY.qrSheetReady, [data.userId], { count: tags.length }, { societyId: data.societyId });
  return { fileId };
}
export async function rotateQrToken(
  ctx: Ctx,
  id: number,
  version: number,
): Promise<{ qrUrl: string; version: number }> {
  const societyId = societyIdOf(ctx);
  const a = await vendorsTx(async t => {
    const row = await lockRow(Asset, societyId, id, t, assetNotFound, { version });
    row.qrToken = newQrToken();
    row.version += 1;
    row.updatedBy = userIdOf(ctx);
    await row.save({ transaction: t });
    await auditVendors(ctx, t, {
      action: AUDIT.assetQrRotated,
      entityType: ENTITY.asset,
      entityId: row.id,
      entityLabel: row.assetCode,
      before: { version },
      after: { version: row.version },
    });
    return row;
  });
  return { qrUrl: qrUrlOf(a.qrToken), version: a.version };
}
/** BR-21-50: only the caller's society (another society's token → 404); malformed token → `404 ASSET_NOT_FOUND`. */
export async function scanAsset(ctx: Ctx, qrToken: string): Promise<unknown> {
  const societyId = societyIdOf(ctx);
  if (!QR_TOKEN_RE.test(qrToken)) throw assetNotFound();
  // BINARY: the collation is case-insensitive, tokens are not
  const row = await listRowOf(societyId, 'a.qrToken = BINARY :qrToken', { qrToken });
  if (!row) throw assetNotFound();
  const labels = await locationLabels(societyId, [row.locationNodeId]);
  const [open, last] = await Promise.all([
    WorkOrder.findAll({
      where: { societyId, assetId: row.id, status: { [Op.in]: OPEN_WO } },
      order: [
        ['dueAt', 'ASC'],
        ['id', 'ASC'],
      ],
      limit: 50,
    }),
    WorkOrder.findOne({
      where: { societyId, assetId: row.id, status: { [Op.in]: ['COMPLETED', 'VERIFIED'] } },
      order: [
        ['completedAt', 'DESC'],
        ['id', 'DESC'],
      ],
    }),
  ]);
  return {
    ...listItem(row, labels, todayOf(ctx)),
    openWorkOrders: open.map(w => ({
      id: w.id,
      workOrderNo: w.workOrderNo,
      title: w.title,
      status: w.status,
      priority: w.priority,
      dueAt: iso(w.dueAt),
    })),
    lastService: last ? { workOrderNo: last.workOrderNo, completedAt: iso(last.completedAt) } : null,
  };
}

// ------------------------------------------------------------------ 8.10 readers and the warranty reminder
/** 8.10 `assets.summary` (modules 24 and 30). */
export async function assetsSummary(societyId: number, today: string) {
  const byStatus = Object.fromEntries(
    ['ACTIVE', 'UNDER_MAINTENANCE', 'BREAKDOWN', 'STANDBY', 'RETIRED', 'DISPOSED'].map(s => [s, 0]),
  ) as Record<AssetStatus, number>;
  const rows = await selectRows<{ status: AssetStatus; n: number }>(
    'SELECT status, COUNT(*) AS n FROM assets WHERE societyId = :s AND deletedAt IS NULL GROUP BY status',
    { s: societyId },
  );
  let total = 0;
  for (const r of rows) {
    byStatus[r.status] = Number(r.n);
    total += Number(r.n);
  }
  const to = addDaysYmd(today, 30);
  const [x] = await selectRows<{ amc: number; stat: number; open: number; overdue: number }>(
    `SELECT
       (SELECT COUNT(*) FROM assets a JOIN vendor_contracts c ON c.id = a.amcContractId
         WHERE a.societyId = :s AND a.deletedAt IS NULL AND c.status = 'ACTIVE' AND c.endDate BETWEEN :today AND :to) AS amc,
       (SELECT COUNT(*) FROM assets WHERE societyId = :s AND deletedAt IS NULL AND statutoryType <> 'NONE'
         AND status NOT IN ('RETIRED','DISPOSED') AND statutoryValidUntil <= :to) AS stat,
       (SELECT COUNT(*) FROM work_orders WHERE societyId = :s AND status IN ('OPEN','ASSIGNED','IN_PROGRESS','ON_HOLD')) AS open,
       (SELECT COUNT(*) FROM work_orders WHERE societyId = :s AND status IN ('OPEN','ASSIGNED','IN_PROGRESS','ON_HOLD')
         AND dueAt < :now) AS overdue`,
    { s: societyId, today, to, now: now() },
  );
  return {
    total,
    byStatus,
    amcExpiring30: Number(x?.amc ?? 0),
    statutoryDue30: Number(x?.stat ?? 0),
    openWorkOrders: Number(x?.open ?? 0),
    overdueWorkOrders: Number(x?.overdue ?? 0),
  };
}
/**
 * `vendors:kyc-expiry` warranty part (9.1; 21.1's processor calls it per society that may run): assets whose `warrantyUntil` is within 30 days and
 * not yet notified get `warrantyNotifiedAt` (set under the row lock, before notifying) and `vendors.warranty_expiring` to users with
 * `vendors.assets.edit`. Needs `assets.warranty_and_amc_links`. Returns the number of reminders.
 */
export async function warrantyReminders(societyId: number, today: string): Promise<number> {
  if (!(await isFeatureOn(societyId, featureKey(ENT.warrantyAmc)))) return 0;
  const due = await Asset.findAll({
    where: {
      societyId,
      warrantyNotifiedAt: null,
      status: { [Op.notIn]: [...ASSET_ENDED] },
      warrantyUntil: { [Op.between]: [today, addDaysYmd(today, LIMITS.warrantyReminderDays)] },
    },
    attributes: ['id'],
  });
  if (!due.length) return 0;
  const recipients = await usersWithPermission(societyId, PERM.assetsEdit);
  let sent = 0;
  for (const { id } of due) {
    await vendorsTx(async t => {
      const a = await Asset.findOne({ where: { id, societyId }, transaction: t, lock: t.LOCK.UPDATE });
      if (!a || a.warrantyNotifiedAt) return;
      a.warrantyNotifiedAt = now();
      await a.save({ transaction: t });
      notifyAfterCommit(
        t,
        NOTIFY.warrantyExpiring,
        recipients,
        { assetCode: a.assetCode, assetName: a.name, warrantyUntil: ymdOf(a.warrantyUntil) },
        { societyId },
      );
      sent += 1;
    });
  }
  return sent;
}
