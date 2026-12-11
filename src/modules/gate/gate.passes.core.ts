import { Op, type Transaction } from 'sequelize';
import { Society, Visitor, VisitorEntry, VisitorPass } from '../../models';
import { now } from '../../lib/clock';
import { audit } from '../../utils/audit';
import { AppError, NotFoundError, PaymentRequiredError, UnprocessableError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { entitlements } from '../subscriptions/subscriptions.public';
import {
  AUDIT,
  ENT,
  ENTITY,
  ERR,
  FILE_PURPOSE,
  LIMITS,
  NOTIFY,
  RT,
  roomGate,
  type VisitorType,
  type Weekday,
} from './gate.constants';
import {
  decryptCode,
  encryptCode,
  newQrNonce,
  normaliseMobile,
  normaliseVehicle,
  passCodeHash,
  randomDigits,
  signQr,
  verifyQr,
} from './gate.crypto';
import { entryDto } from './gate.dto';
import { matchBlacklist, recordHit, visitorBlacklistedError } from './gate.blacklist.core';
import { gatePorts } from './gate.ports';
import {
  afterAdmit,
  assertPassWindow,
  daysToMask,
  deviceTime,
  localDate,
  maskToDays,
  maxGuestsForPass,
  passCheckError,
  passExpiry,
  passValidNow,
  passValidText,
} from './gate.rules';
import {
  activeUnit,
  defaultGateNode,
  deferFail,
  emitAfterCommit,
  gateSettings,
  lockRow,
  notifyAfterCommit,
  replayOf,
  societyIdOf,
  touchReports,
  unitLabels,
  userNames,
  type Deferred,
} from './gate.shared';
import { passMachine } from './gate.state';
import type { EntryDto, GateSite, OfflineMeta, PassFacts } from './gate.types';
import { guestParkingIn, upsertVisitor } from './gate.visitors.core';

/** Pass core (8.5.5, 8.5.6, 8.10.3, 8.10.4; BR-17-28 to 33, BR-17-58). Codes and QR tokens never reach audit rows or logs. */

export interface CreatePassInput {
  passType: 'ONE_TIME' | 'RECURRING';
  unitId?: number | null;
  hostType?: 'UNIT' | 'SOCIETY';
  visitorType: VisitorType;
  visitorName: string;
  visitorMobile?: string | null;
  purpose?: string | null;
  guestCount?: number;
  validFrom?: string | Date;
  validUntil?: string | Date;
  maxEntries?: number;
  startDate?: string;
  endDate?: string;
  daysOfWeek?: Weekday[];
  windowStart?: string;
  windowEnd?: string;
  notifyOnEntry?: boolean;
  noteForGuard?: string | null;
  sendToVisitor?: boolean;
}
export interface PassWithSecrets {
  id: number;
  passType: string;
  status: string;
  unitLabel: string | null;
  visitorName: string;
  code: string;
  qrToken: string;
  shareUrl: string;
  validFrom: Date | null;
  validUntil: Date | null;
  startDate: string | null;
  endDate: string | null;
  maxEntries: number | null;
  guestCount: number;
  version: number;
}

const factsOf = (p: VisitorPass): PassFacts => ({
  status: p.status,
  passType: p.passType,
  validFrom: p.validFrom,
  validUntil: p.validUntil,
  maxEntries: p.maxEntries,
  entriesUsed: p.entriesUsed,
  startDate: p.startDate,
  endDate: p.endDate,
  daysOfWeek: p.daysOfWeek,
  windowStart: p.windowStart,
  windowEnd: p.windowEnd,
  lastUsedDate: p.lastUsedDate,
  lastUsedAt: p.lastUsedAt,
});
const passInvalid = () => new UnprocessableError(ERR.passInvalid, 'This pass is not valid');
const hhmmss = (t: string) => (t.length === 5 ? `${t}:00` : t);

/** BR-17-30 QR token of a pass (signed with the current `qrNonce`). */
export const qrTokenOf = (p: VisitorPass): string =>
  signQr({ p: p.id, s: p.societyId, n: p.qrNonce, e: Math.floor(passExpiry(factsOf(p)).getTime() / 1000) });

/** The host's view: decrypted code, QR token and share link (8.10.3 response, GET `/me/visitor-passes/:id`). */
export async function passSecrets(p: VisitorPass): Promise<PassWithSecrets> {
  const qrToken = qrTokenOf(p);
  const units = await unitLabels(p.societyId, [p.unitId]);
  return {
    id: p.id,
    passType: p.passType,
    status: p.status,
    unitLabel: p.unitId ? (units.get(p.unitId) ?? null) : null,
    visitorName: p.visitorName,
    code: decryptCode(p.codeEnc),
    qrToken,
    shareUrl: gatePorts().residentApp.passShareUrl(qrToken),
    validFrom: p.validFrom,
    validUntil: p.validUntil,
    startDate: p.startDate,
    endDate: p.endDate,
    maxEntries: p.maxEntries,
    guestCount: p.guestCount,
    version: p.version,
  };
}

/** BR-17-29: a 6-digit code unique among ACTIVE passes of the society (up to 5 draws). */
async function freshCode(societyId: number, t: Transaction): Promise<{ code: string; hash: string }> {
  for (let i = 0; i < LIMITS.passCodeDraws; i++) {
    const code = randomDigits(6);
    const hash = passCodeHash(societyId, code);
    const clash = await VisitorPass.count({
      where: { societyId, status: 'ACTIVE', codeHash: hash },
      transaction: t,
    });
    if (!clash) return { code, hash };
  }
  throw new AppError(503, 'PASS_CODE_UNAVAILABLE', 'Could not draw a free pass code; try again');
}

/**
 * 8.10.3 create (resident with `opts.admin = false`: `unitId` must be one of `ctx.unitIds`; admin: any active unit or `hostType = SOCIETY`). Checks
 * BR-17-28 (windows, 50 active per unit), entitlements (RECURRING, group size, SOCIETY host: `402 FEATURE_NOT_IN_PLAN`), BR-17-29 code, BR-17-30 QR.
 * Audit without the code; after commit `gate.pass.changed` and, with `sendToVisitor`, `gate.pass_shared` to the visitor's mobile.
 */
export async function createPass(
  ctx: Ctx,
  input: CreatePassInput,
  opts: { admin: boolean },
  t: Transaction,
): Promise<PassWithSecrets> {
  const societyId = societyIdOf(ctx);
  const hostType = opts.admin ? (input.hostType ?? 'UNIT') : 'UNIT';
  let unitId: number | null = null;
  if (hostType === 'UNIT') {
    if (!input.unitId) throw new NotFoundError(ERR.unitNotFound, 'Unit not found');
    if (!opts.admin && !(ctx.unitIds ?? []).includes(input.unitId))
      throw new NotFoundError(ERR.unitNotFound, 'Unit not found');
    unitId = (await activeUnit(societyId, input.unitId, t)).id;
  }
  const feature = async (key: string) => {
    if (!(await entitlements.isFeatureOn(societyId, key as never)))
      throw new PaymentRequiredError(ERR.featureNotInPlan, 'Your plan does not include this', [
        { field: 'feature', message: key, key },
      ]);
  };
  if (input.passType === 'RECURRING') await feature(ENT.recurring);
  if (hostType === 'SOCIETY') await feature(ENT.eventGuestList);
  const guestCount = input.guestCount ?? 1;
  if (guestCount > LIMITS.guestCountBase) await feature(ENT.groupInvite);
  if (guestCount < 1 || guestCount > maxGuestsForPass(true))
    throw new UnprocessableError(ERR.businessRuleFailed, 'Guests 1 to 200', [
      { field: 'guestCount', message: '1 to 200' },
    ]);
  const s = await gateSettings(societyId);
  const at = now();
  const visitorMobile = input.visitorMobile ? normaliseMobile(input.visitorMobile) : null;
  if (input.visitorMobile && !visitorMobile)
    throw new UnprocessableError(ERR.businessRuleFailed, 'Invalid mobile', [
      { field: 'visitorMobile', message: 'Invalid' },
    ]);
  let window: Partial<VisitorPass>;
  if (input.passType === 'ONE_TIME') {
    if (!input.validFrom || !input.validUntil)
      throw new UnprocessableError(ERR.passWindowInvalid, 'Give the validity window', [
        { field: 'validFrom', message: 'Required' },
      ]);
    const w = {
      passType: 'ONE_TIME' as const,
      validFrom: new Date(input.validFrom),
      validUntil: new Date(input.validUntil),
      maxEntries: input.maxEntries ?? 1,
    };
    assertPassWindow(w, at, s.passMaxDays);
    window = { validFrom: w.validFrom, validUntil: w.validUntil, maxEntries: w.maxEntries };
  } else {
    if (
      !input.startDate ||
      !input.endDate ||
      !input.daysOfWeek?.length ||
      !input.windowStart ||
      !input.windowEnd
    )
      throw new UnprocessableError(ERR.passWindowInvalid, 'Give dates, days and the daily window', [
        { field: 'startDate', message: 'Required' },
      ]);
    const w = {
      passType: 'RECURRING' as const,
      startDate: input.startDate,
      endDate: input.endDate,
      daysOfWeek: daysToMask(input.daysOfWeek),
      windowStart: input.windowStart,
      windowEnd: input.windowEnd,
    };
    assertPassWindow(w, at, s.passMaxDays);
    window = {
      startDate: w.startDate,
      endDate: w.endDate,
      daysOfWeek: w.daysOfWeek,
      windowStart: hhmmss(w.windowStart),
      windowEnd: hhmmss(w.windowEnd),
    };
  }
  if (unitId) {
    const active = await VisitorPass.count({
      where: { societyId, unitId, status: 'ACTIVE' },
      transaction: t,
    });
    if (active >= LIMITS.passesPerUnit)
      throw new UnprocessableError(ERR.passLimitReached, 'This flat already has 50 active passes');
  }
  const { code, hash } = await freshCode(societyId, t);
  const p = await VisitorPass.create(
    {
      societyId,
      passType: input.passType,
      hostType,
      unitId,
      hostUserId: ctx.user!.id,
      visitorType: input.visitorType,
      visitorName: input.visitorName.trim().slice(0, 120),
      visitorMobile,
      visitorId: null,
      purpose: input.purpose ?? null,
      guestCount,
      validFrom: window.validFrom ?? null,
      validUntil: window.validUntil ?? null,
      maxEntries: window.maxEntries ?? null,
      startDate: window.startDate ?? null,
      endDate: window.endDate ?? null,
      daysOfWeek: window.daysOfWeek ?? null,
      windowStart: window.windowStart ?? null,
      windowEnd: window.windowEnd ?? null,
      lastUsedAt: null,
      lastUsedDate: null,
      codeHash: hash,
      codeEnc: encryptCode(code),
      qrNonce: newQrNonce(),
      notifyOnEntry: input.notifyOnEntry ?? true,
      noteForGuard: input.noteForGuard ?? null,
      cancelledAt: null,
      cancelledBy: null,
      cancelReason: null,
      createdBy: ctx.user!.id,
      updatedBy: ctx.user!.id,
    },
    { transaction: t },
  );
  await audit(
    ctx,
    {
      action: AUDIT.passCreated,
      entityType: ENTITY.visitorPass,
      entityId: p.id,
      entityLabel: p.visitorName,
      after: {
        passType: p.passType,
        hostType,
        unitId,
        guestCount,
        validFrom: p.validFrom,
        validUntil: p.validUntil,
        startDate: p.startDate,
        endDate: p.endDate,
      },
      societyId,
    },
    t,
  );
  emitAfterCommit(t, roomGate(societyId), RT.passChanged, { passId: p.id, status: 'ACTIVE' });
  touchReports(t, societyId);
  const secrets = await passSecrets(p);
  if (visitorMobile && (input.sendToVisitor ?? true)) {
    const society = await Society.findByPk(societyId, { attributes: ['name'], transaction: t });
    const validText = passValidText({
      validFrom: p.validFrom,
      validUntil: p.validUntil,
      startDate: p.startDate,
      endDate: p.endDate,
      windowStart: input.windowStart,
      windowEnd: input.windowEnd,
    });
    notifyAfterCommit(
      t,
      NOTIFY.passShared,
      [{ mobile: visitorMobile }],
      {
        passId: p.id,
        visitorName: p.visitorName,
        hostName: ctx.user?.name ?? 'Your host',
        societyName: society?.name ?? '',
        code,
        shareUrl: secrets.shareUrl,
        validText,
      },
      { societyId },
    );
  }
  return secrets;
}

/**
 * BR-17-31: the pass of a code or QR token, or `422 PASS_INVALID` (unknown code, bad signature, other society, rotated nonce: one message for all).
 * Codes look among ACTIVE passes first, then any (so a used or expired code reports its real status).
 */
export async function resolvePass(
  societyId: number,
  input: { code?: string | null; qrToken?: string | null },
  t?: Transaction,
  lock = false,
): Promise<VisitorPass> {
  const opts = { transaction: t, ...(lock && t ? { lock: t.LOCK.UPDATE } : {}) };
  if (input.qrToken) {
    const q = verifyQr(input.qrToken);
    if (!q || q.s !== societyId) throw passInvalid();
    const p = await VisitorPass.findOne({ where: { id: q.p, societyId }, ...opts });
    if (!p || p.qrNonce !== q.n) throw passInvalid();
    return p;
  }
  if (!input.code || !/^\d{6}$/.test(input.code)) throw passInvalid();
  const hash = passCodeHash(societyId, input.code);
  const p =
    (await VisitorPass.findOne({ where: { societyId, codeHash: hash, status: 'ACTIVE' }, ...opts })) ??
    (await VisitorPass.findOne({ where: { societyId, codeHash: hash }, order: [['id', 'DESC']], ...opts }));
  if (!p) throw passInvalid();
  return p;
}

/** 8.5.5 verify (no side effects): the pass card for the console, or the BR-17-31 error. Blacklist on the pass mobile is informative here. */
export async function verifyPass(ctx: Ctx, input: { code?: string | null; qrToken?: string | null }) {
  const societyId = societyIdOf(ctx);
  const p = await resolvePass(societyId, input);
  const s = await gateSettings(societyId);
  const check = passValidNow(factsOf(p), now(), s.passGraceMinutes);
  if (!check.ok) throw passCheckError(check);
  const [units, hosts, bl] = await Promise.all([
    unitLabels(societyId, [p.unitId]),
    userNames([p.hostUserId]),
    matchBlacklist(societyId, { mobile: p.visitorMobile, name: p.visitorName }),
  ]);
  return {
    passId: p.id,
    passType: p.passType,
    unitLabel: p.unitId ? (units.get(p.unitId) ?? null) : null,
    hostName: hosts.get(p.hostUserId) ?? null,
    visitorType: p.visitorType,
    visitorName: p.visitorName,
    guestCount: p.guestCount,
    entriesUsed: p.entriesUsed,
    maxEntries: p.maxEntries,
    validFrom: p.validFrom,
    validUntil: p.validUntil,
    startDate: p.startDate,
    endDate: p.endDate,
    windowStart: p.windowStart?.slice(0, 5) ?? null,
    windowEnd: p.windowEnd?.slice(0, 5) ?? null,
    noteForGuard: p.noteForGuard,
    blacklist: bl.action ? { entryId: bl.entryId, action: bl.action, reason: bl.reason } : null,
  };
}

/**
 * 8.5.6 admit: verify (online failures throw; an offline replay of a used-up or cancelled pass is stored INSIDE with `syncConflict` BR-17-58),
 * blacklist on the pass mobile (BLOCK → `deferFail(VISITOR_BLACKLISTED)` with the hit counted), then under the pass row lock: visitor upsert, entry
 * INSIDE `source = PASS`, `entriesUsed`, `lastUsedAt`, `lastUsedDate`, USED when exhausted. Replays of the same `clientEventId` return the stored entry.
 */
export async function admitPass(
  ctx: Ctx,
  site: GateSite,
  input: OfflineMeta & {
    code?: string | null;
    qrToken?: string | null;
    clientEventId: string;
    guestCount?: number;
    vehicleNumber?: string | null;
    photoFileId?: number | null;
    guestParking?: { slotId?: number; hours?: number } | null;
  },
  t: Transaction,
): Promise<
  | { entry: EntryDto; pass: { id: number; status: string; entriesUsed: number }; duplicate: boolean }
  | Deferred
> {
  const societyId = societyIdOf(ctx);
  const at = now();
  const dtm = deviceTime(input.deviceRecordedAt ? new Date(input.deviceRecordedAt) : null, at);
  const p = await resolvePass(societyId, input, t, true);
  const vehicle = input.vehicleNumber ? normaliseVehicle(input.vehicleNumber) : null;
  if (input.vehicleNumber && !vehicle)
    throw new UnprocessableError(ERR.businessRuleFailed, 'Invalid vehicle number', [
      { field: 'vehicleNumber', message: 'Invalid' },
    ]);
  const guestCount = input.guestCount ?? p.guestCount;
  const replay = await replayOf(
    VisitorEntry,
    societyId,
    input.clientEventId,
    { passId: p.id, guestCount, vehicleNumber: vehicle },
    t,
  );
  if (replay)
    return {
      entry: await entryDto(societyId, replay, { viewer: 'GATE' }, t),
      pass: { id: p.id, status: p.status, entriesUsed: p.entriesUsed },
      duplicate: true,
    };
  if (guestCount < 1 || guestCount > p.guestCount)
    throw new UnprocessableError(ERR.businessRuleFailed, `Guests 1 to ${p.guestCount}`, [
      { field: 'guestCount', message: 'Above the pass' },
    ]);
  const s = await gateSettings(societyId);
  const check = passValidNow(factsOf(p), dtm.at, s.passGraceMinutes);
  let conflict: 'PASS_OVERUSED' | 'PASS_CANCELLED' | 'CLOCK_SKEW' | null = dtm.clockSkew
    ? 'CLOCK_SKEW'
    : null;
  if (!check.ok) {
    if (dtm.offlineCaptured && check.code === 'PASS_USED') conflict = 'PASS_OVERUSED';
    else if (dtm.offlineCaptured && check.code === 'PASS_CANCELLED') conflict = 'PASS_CANCELLED';
    else throw passCheckError(check);
  }
  const match = await matchBlacklist(societyId, {
    mobile: p.visitorMobile,
    vehicleNumber: vehicle,
    name: p.visitorName,
  });
  if (match.action === 'BLOCK') {
    await recordHit(ctx, site, match.entryId!, t);
    return deferFail(visitorBlacklistedError(match.reason));
  }
  if (match.action === 'WATCH') await recordHit(ctx, site, match.entryId!, t);
  const visitor = await upsertVisitor(
    societyId,
    { name: p.visitorName, mobile: p.visitorMobile },
    ctx.user?.id ?? null,
    t,
  );
  const entryGate = site.gateNodeId ?? (await defaultGateNode(societyId, t));
  if (!entryGate) throw new UnprocessableError(ERR.gateInvalid, 'The society has no active gate');
  const hosts = await userNames([p.hostUserId], t);
  const e = await VisitorEntry.create(
    {
      societyId,
      visitorId: visitor.id,
      destination: p.unitId ? 'UNIT' : 'SOCIETY_OFFICE',
      unitId: p.unitId,
      groupKey: null,
      visitorType: p.visitorType,
      purpose: p.purpose,
      guestCount,
      vehicleNumber: vehicle,
      photoFileId: input.photoFileId ?? null,
      status: 'INSIDE',
      source: 'PASS',
      passId: p.id,
      decisionSource: 'PASS',
      decidedByUserId: p.hostUserId,
      decidedByName: hosts.get(p.hostUserId) ?? null,
      decidedAt: dtm.at,
      decisionNote: null,
      approvalRequestedAt: null,
      approvalExpiresAt: null,
      entryGateNodeId: entryGate,
      exitGateNodeId: null,
      guardDeviceId: site.deviceId,
      checkedInAt: dtm.at,
      checkedInBy: ctx.user?.id ?? null,
      checkedOutAt: null,
      checkedOutBy: null,
      expectedMinutes: null,
      overstayAlertedAt: null,
      blacklistEntryId: match.action === 'WATCH' ? match.entryId : null,
      clientEventId: input.clientEventId,
      deviceRecordedAt: input.deviceRecordedAt ? new Date(input.deviceRecordedAt) : null,
      offlineCaptured: dtm.offlineCaptured,
      syncConflict: conflict,
      createdBy: ctx.user?.id ?? null,
      updatedBy: ctx.user?.id ?? null,
    },
    { transaction: t },
  );
  if (input.photoFileId)
    await gatePorts().files.link(
      ctx,
      [input.photoFileId],
      'visitor_entry',
      e.id,
      FILE_PURPOSE.visitorPhoto,
      t,
    );
  await Visitor.increment('visitCount', { by: 1, where: { id: visitor.id }, transaction: t });
  if (!visitor.firstVisitAt)
    await Visitor.update({ firstVisitAt: dtm.at }, { where: { id: visitor.id }, transaction: t });
  if (p.status === 'ACTIVE') {
    const after = afterAdmit(factsOf(p), dtm.at);
    p.entriesUsed = Math.min(after.entriesUsed, p.maxEntries ?? after.entriesUsed);
    p.lastUsedAt = dtm.at;
    p.lastUsedDate = after.lastUsedDate;
    if (after.usedUp) p.status = passMachine.assert(p.status, 'USE_UP');
  }
  p.visitorId = p.visitorId ?? visitor.id;
  p.version += 1;
  await p.save({ transaction: t });
  await audit(
    ctx,
    {
      action: AUDIT.passUsed,
      entityType: ENTITY.visitorPass,
      entityId: p.id,
      after: { entriesUsed: p.entriesUsed, status: p.status, syncConflict: conflict },
      societyId,
    },
    t,
  );
  await audit(
    ctx,
    {
      action: AUDIT.entryCreated,
      entityType: ENTITY.visitorEntry,
      entityId: e.id,
      entityLabel: visitor.name,
      after: {
        status: 'INSIDE',
        source: 'PASS',
        passId: p.id,
        unitId: e.unitId,
        clientEventId: e.clientEventId,
        syncConflict: conflict,
      },
      societyId,
    },
    t,
  );
  const label = p.unitId ? ((await unitLabels(societyId, [p.unitId], t)).get(p.unitId) ?? null) : null;
  emitAfterCommit(t, roomGate(societyId), RT.passChanged, { passId: p.id, status: p.status });
  emitAfterCommit(t, roomGate(societyId), RT.gateVisitorUpdated, {
    entryId: e.id,
    status: e.status,
    unitLabel: label,
    visitorName: visitor.name,
    mobileMasked: null,
    decidedByName: e.decidedByName,
  });
  if (e.unitId) {
    emitAfterCommit(t, `unit:${e.unitId}`, RT.visitorEntered, {
      entryId: e.id,
      visitorName: visitor.name,
      source: 'PASS',
      checkedInAt: e.checkedInAt,
    });
    if (p.notifyOnEntry)
      notifyAfterCommit(
        t,
        NOTIFY.visitorEntered,
        [p.hostUserId],
        { entryId: e.id, visitorName: visitor.name, visitorType: e.visitorType, unitLabel: label },
        { societyId },
      );
  }
  touchReports(t, societyId);
  await guestParkingIn(ctx, e, visitor.name, input.guestParking, t);
  return {
    entry: await entryDto(societyId, e, { viewer: 'GATE' }, t),
    pass: { id: p.id, status: p.status, entriesUsed: p.entriesUsed },
    duplicate: false,
  };
}

/** 8.10.4 cancel (resident of the unit, or admin): ACTIVE → CANCELLED with the version check. */
export async function cancelPass(
  ctx: Ctx,
  passId: number,
  input: { reason?: string | null; version: number; admin: boolean },
  t: Transaction,
): Promise<VisitorPass> {
  const societyId = societyIdOf(ctx);
  const p = await lockRow(VisitorPass, societyId, passId, t, ERR.passNotFound);
  if (!input.admin && (!p.unitId || !(ctx.unitIds ?? []).includes(p.unitId)))
    throw new NotFoundError(ERR.passNotFound, 'Pass not found');
  if (p.version !== input.version)
    throw new AppError(409, ERR.staleVersion, 'This pass was changed. Reload and try again.');
  p.status = passMachine.assert(p.status, 'CANCEL');
  p.cancelledAt = now();
  p.cancelledBy = ctx.user?.id ?? null;
  p.cancelReason = input.reason ?? null;
  p.version += 1;
  p.updatedBy = ctx.user?.id ?? null;
  await p.save({ transaction: t });
  await audit(
    ctx,
    {
      action: AUDIT.passCancelled,
      entityType: ENTITY.visitorPass,
      entityId: p.id,
      before: { status: 'ACTIVE' },
      after: { status: 'CANCELLED' },
      reason: input.reason ?? null,
      societyId,
    },
    t,
  );
  emitAfterCommit(t, roomGate(societyId), RT.passChanged, { passId: p.id, status: p.status });
  touchReports(t, societyId);
  return p;
}

/** 8.10.4 regenerate (resident of the unit): new code, hash, ciphertext and `qrNonce` (old QR and code stop working). */
export async function regenerateCode(
  ctx: Ctx,
  passId: number,
  version: number,
  t: Transaction,
): Promise<PassWithSecrets> {
  const societyId = societyIdOf(ctx);
  const p = await lockRow(VisitorPass, societyId, passId, t, ERR.passNotFound);
  if (!p.unitId || !(ctx.unitIds ?? []).includes(p.unitId))
    throw new NotFoundError(ERR.passNotFound, 'Pass not found');
  if (p.version !== version)
    throw new AppError(409, ERR.staleVersion, 'This pass was changed. Reload and try again.');
  passMachine.assert(p.status, 'REGENERATE');
  const { code, hash } = await freshCode(societyId, t);
  p.codeHash = hash;
  p.codeEnc = encryptCode(code);
  p.qrNonce = newQrNonce();
  p.version += 1;
  p.updatedBy = ctx.user?.id ?? null;
  await p.save({ transaction: t });
  await audit(
    ctx,
    { action: AUDIT.passCodeRegenerated, entityType: ENTITY.visitorPass, entityId: p.id, societyId },
    t,
  );
  emitAfterCommit(t, roomGate(societyId), RT.passChanged, { passId: p.id, status: p.status });
  return passSecrets(p);
}

/** Passes valid in the next 24 hours (bootstrap 8.12.1 and lookup `passesValidToday`). */
export async function passesForWindow(societyId: number, from: Date, until: Date): Promise<VisitorPass[]> {
  const today = localDate(from);
  return VisitorPass.findAll({
    where: {
      societyId,
      status: 'ACTIVE',
      [Op.or]: [
        { passType: 'ONE_TIME', validFrom: { [Op.lte]: until }, validUntil: { [Op.gte]: from } },
        { passType: 'RECURRING', startDate: { [Op.lte]: localDate(until) }, endDate: { [Op.gte]: today } },
      ],
    },
    order: [['id', 'ASC']],
  });
}

// ------------------------------------------------------------------ public pass page (module 25 share link `/p/<qrToken>`)
export interface PublicPassView {
  societyName: string;
  visitorName: string;
  passType: string;
  /** ACTIVE, USED, CANCELLED or EXPIRED (an ACTIVE pass past its expiry reads EXPIRED). */
  status: string;
  validFrom: Date | null;
  validUntil: Date | null;
  startDate: string | null;
  endDate: string | null;
  daysOfWeek: string[] | null;
  windowStart: string | null;
  windowEnd: string | null;
  validText: string;
  guestCount: number;
  /** The 6-digit code and the QR token: only while the pass can still be used (status ACTIVE), else null. */
  code: string | null;
  qrToken: string | null;
}

const publicPassNotFound = () => new NotFoundError('PASS_NOT_FOUND', 'This pass link is not valid');

/**
 * `GET /public/passes/:token` (no sign-in): what the guest needs on their phone. The signed QR token is the only key; a forged,
 * rotated (new code) or unknown token, and a pass of a CLOSED society, are one 404. No ids, mobiles, flat or host.
 */
export async function publicPass(token: string): Promise<PublicPassView> {
  const q = verifyQr(token);
  if (!q) throw publicPassNotFound();
  const p = await VisitorPass.findOne({ where: { id: q.p, societyId: q.s } });
  if (!p || p.qrNonce !== q.n) throw publicPassNotFound();
  const society = await Society.findByPk(p.societyId, { attributes: ['id', 'name', 'status'] });
  if (!society || society.status === 'CLOSED') throw publicPassNotFound();
  const status = p.status === 'ACTIVE' && now() > passExpiry(factsOf(p)) ? 'EXPIRED' : p.status;
  const usable = status === 'ACTIVE';
  return {
    societyName: society.name,
    visitorName: p.visitorName,
    passType: p.passType,
    status,
    validFrom: p.validFrom,
    validUntil: p.validUntil,
    startDate: p.startDate,
    endDate: p.endDate,
    daysOfWeek: p.daysOfWeek ? maskToDays(p.daysOfWeek) : null,
    windowStart: p.windowStart?.slice(0, 5) ?? null,
    windowEnd: p.windowEnd?.slice(0, 5) ?? null,
    validText: passValidText(p),
    guestCount: p.guestCount,
    code: usable ? decryptCode(p.codeEnc) : null,
    qrToken: usable ? qrTokenOf(p) : null,
  };
}
