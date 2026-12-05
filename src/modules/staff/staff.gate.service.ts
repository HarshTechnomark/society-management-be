import { Op } from 'sequelize';
import { DomesticHelp, DomesticHelpUnit, SocietyStaff, StaffAttendance, StaffShift } from '../../models';
import { now } from '../../lib/clock';
import { kv } from '../../lib/kv';
import { logger } from '../../lib/logger';
import { UnprocessableError } from '../../utils/errors';
import type { Ctx } from '../../types/context';
import { notify } from '../communication/communication.public';
import {
  ERR,
  LIMITS,
  NOTIFY,
  PERM,
  type BlockReason,
  type Direction,
  type GateMethod,
  type PersonType,
} from './staff.constants';
import {
  checkinCode,
  checkinExpiresAt,
  isPasscode,
  parseQr,
  passcodeLookup,
  passcodeOwner,
} from './staff.credentials';
import { lifecycle } from './staff.lifecycle';
import { staffPorts } from './staff.ports';
import { isWorkDay, maskMobile } from './staff.rules';
import {
  assertGateNode,
  credentialNotRecognised,
  helpsOnAbsence,
  insideSets,
  locationLabels,
  membersWith,
  societyIdOf,
  staffSettings,
  staffTx,
  todayOf,
  toRecipients,
  unitLabels,
  userIdOf,
  userNames,
} from './staff.shared';
import { hhmm } from './staff.time';
import type { InsideDto, InsideRowDto, PersonCardDto, VisitEventDto } from './staff.types';

/**
 * Part 20.4 guard console (8.23, 8.24): search, credential lookup (with the BR-20-22 / 8.23 probe counter), inside now, the rotating self
 * check-in code and `POST /gate/staff/entries` (through `lifecycle.recordVisit`). Guards always see masked phones (BR-20-55) and only the flat
 * labels and today's schedule of a help (section 13).
 */

type Person = { type: 'STAFF'; row: SocietyStaff } | { type: 'HELP'; row: DomesticHelp };

// ------------------------------------------------------------------ person cards (8.23)
/** 8.23 cards of several people (one batch per extra). */
export async function personCards(ctx: Ctx, people: readonly Person[]): Promise<PersonCardDto[]> {
  if (!people.length) return [];
  const societyId = societyIdOf(ctx);
  const today = todayOf(ctx);
  const staffRows = people.filter(p => p.type === 'STAFF').map(p => p.row as SocietyStaff);
  const helpRows = people.filter(p => p.type === 'HELP').map(p => p.row as DomesticHelp);
  const staffIds = staffRows.map(s => s.id);
  const helpIds = helpRows.map(h => h.id);
  const [settings, staffInside, helpInside, links, shifts, absent, staffLeave] = await Promise.all([
    staffSettings(societyId),
    insideSets(societyId, 'STAFF', staffIds),
    insideSets(societyId, 'HELP', helpIds),
    helpIds.length
      ? DomesticHelpUnit.findAll({
          where: { societyId, domesticHelpId: { [Op.in]: helpIds }, status: 'ACTIVE' },
          order: [['id', 'ASC']],
        })
      : [],
    staffIds.length
      ? StaffShift.findAll({
          where: { societyId, staffId: { [Op.in]: staffIds }, dutyDate: today, status: 'PUBLISHED' },
          order: [['startAt', 'ASC']],
        })
      : [],
    helpsOnAbsence(societyId, helpIds, today),
    staffIds.length
      ? StaffAttendance.findAll({
          where: {
            societyId,
            recordType: 'LEAVE',
            personType: 'STAFF',
            leaveStatus: 'APPROVED',
            staffId: { [Op.in]: staffIds },
            leaveFrom: { [Op.lte]: today },
            leaveTo: { [Op.gte]: today },
          },
          attributes: ['staffId'],
        })
      : [],
  ]);
  const labels = await unitLabels(
    societyId,
    links.map(l => l.unitId),
  );
  const onLeave = new Set(staffLeave.map(r => Number(r.staffId)));
  const out: PersonCardDto[] = [];
  for (const p of people) {
    const r = p.row;
    const blacklisted =
      r.status === 'BLACKLISTED' ||
      (r.status === 'ACTIVE' &&
        !!(await staffPorts().blacklist.check(societyId, {
          ...(r.mobile ? { mobile: r.mobile } : {}),
          personType: p.type,
          personId: r.id,
        })));
    let block: BlockReason | null = null;
    let units: string[] = [];
    let todaySchedule: PersonCardDto['todaySchedule'] = [];
    let label: string;
    if (p.type === 'HELP') {
      const mine = links.filter(l => l.domesticHelpId === r.id);
      units = mine.map(l => labels.get(l.unitId) ?? '');
      for (const l of mine) {
        if (!isWorkDay(l.workDaysMask, today)) continue;
        todaySchedule.push({
          unitLabel: labels.get(l.unitId) ?? '',
          from: hhmm(l.slot1From)!,
          to: hhmm(l.slot1To)!,
        });
        if (l.slot2From && l.slot2To)
          todaySchedule.push({
            unitLabel: labels.get(l.unitId) ?? '',
            from: hhmm(l.slot2From)!,
            to: hhmm(l.slot2To)!,
          });
      }
      todaySchedule.sort((a, b) => a.from.localeCompare(b.from));
      label = p.row.helpType;
      // INACTIVE means "no non-ended link" (BR-20-19, 6.2), so the guard sees the no-flat reason, not "not active"
      if (blacklisted) block = 'BLACKLISTED';
      else if (r.status === 'INACTIVE' && !mine.length) block = 'NO_ACTIVE_UNITS';
      else if (r.status !== 'ACTIVE') block = 'NOT_ACTIVE';
      else if (!mine.length) block = 'NO_ACTIVE_UNITS';
    } else {
      todaySchedule = shifts
        .filter(s => s.staffId === r.id)
        .map(s => ({ unitLabel: null, from: hhmm(s.startTime)!, to: hhmm(s.endTime)! }));
      label = p.row.category;
      if (blacklisted) block = 'BLACKLISTED';
      else if (r.status !== 'ACTIVE') block = 'NOT_ACTIVE';
    }
    if (!block && settings.entryRequiresVerification && r.verificationStatus !== 'VERIFIED')
      block = 'VERIFICATION_REQUIRED';
    const open = (p.type === 'STAFF' ? staffInside : helpInside).get(r.id);
    out.push({
      personType: p.type,
      personId: r.id,
      name: r.name,
      label,
      photoFileId: r.photoFileId ?? null,
      status: r.status,
      verificationStatus: r.verificationStatus,
      mobile: maskMobile(r.mobile),
      units,
      todaySchedule,
      insideNow: !!open,
      openVisitId: open?.visitId ?? null,
      canEnter: block === null,
      blockReason: block,
      onAbsenceToday: p.type === 'HELP' ? absent.has(r.id) : onLeave.has(r.id),
    });
  }
  return out;
}

// ------------------------------------------------------------------ search (8.23)
/** `q` 2–40: 4 digits = last 4 of the mobile, else a name prefix. Non-deleted, non-EXITED staff and non-REJECTED help; at most 20. */
export async function searchPeople(
  ctx: Ctx,
  q: string,
  personType?: PersonType,
): Promise<{ items: PersonCardDto[] }> {
  const societyId = societyIdOf(ctx);
  const term = q.trim();
  const byMobile = /^\d{4}$/.test(term);
  const like = byMobile ? `%${term}` : `${term.replace(/[%_\\]/g, m => `\\${m}`)}%`;
  const field = byMobile ? 'mobile' : 'name';
  const max = LIMITS.gateSearchMax;
  const staff =
    personType === 'HELP'
      ? []
      : await SocietyStaff.findAll({
          where: { societyId, status: { [Op.ne]: 'EXITED' }, [field]: { [Op.like]: like } },
          order: [
            ['name', 'ASC'],
            ['id', 'ASC'],
          ],
          limit: max,
        });
  const help =
    personType === 'STAFF'
      ? []
      : await DomesticHelp.findAll({
          where: { societyId, status: { [Op.ne]: 'REJECTED' }, [field]: { [Op.like]: like } },
          order: [
            ['name', 'ASC'],
            ['id', 'ASC'],
          ],
          limit: max,
        });
  const people: Person[] = [
    ...staff.map(row => ({ type: 'STAFF' as const, row })),
    ...help.map(row => ({ type: 'HELP' as const, row })),
  ]
    .sort((a, b) => a.row.name.localeCompare(b.row.name) || a.row.id - b.row.id)
    .slice(0, max);
  return { items: await personCards(ctx, people) };
}

// ------------------------------------------------------------------ lookup (8.23, BR-20-22) and the probe counter
/** 8.23: 10 failed lookups in 10 minutes by one user send `staff.credential_probe` once (when the 10th failure lands). */
export async function countFailedLookup(ctx: Ctx): Promise<void> {
  const userId = userIdOf(ctx);
  if (!userId) return;
  const societyId = societyIdOf(ctx);
  try {
    const hit = await kv().slidingWindowHit(
      `staff-probe:${societyId}:${userId}`,
      LIMITS.probeWindowMs,
      LIMITS.probeFailures,
    );
    if (!hit.allowed || hit.count !== LIMITS.probeFailures) return;
    const [recipients, names] = await Promise.all([
      membersWith(societyId, PERM.incidentsView),
      userNames([userId]),
    ]);
    if (recipients.length)
      await notify(
        NOTIFY.credentialProbe,
        toRecipients(recipients),
        {
          guardName: names.get(userId) ?? ctx.user?.name ?? 'Guard',
          count: LIMITS.probeFailures,
        },
        { societyId },
      );
  } catch (err) {
    logger.warn({ err, societyId }, 'staff credential probe counter failed');
  }
}

async function resolveCredential(
  societyId: number,
  by: { qrPayload?: string; passcode?: string },
): Promise<Person | null> {
  if (by.qrPayload !== undefined) {
    const q = parseQr(by.qrPayload, societyId);
    if (!q) return null;
    if (q.personType === 'STAFF') {
      const row = await SocietyStaff.findOne({ where: { id: q.personId, societyId } });
      return row && row.status !== 'EXITED' && row.qrVersion === q.qrVersion ? { type: 'STAFF', row } : null;
    }
    const row = await DomesticHelp.findOne({ where: { id: q.personId, societyId } });
    return row && row.status !== 'REJECTED' && row.qrVersion === q.qrVersion ? { type: 'HELP', row } : null;
  }
  const passcode = by.passcode;
  if (!isPasscode(passcode)) return null;
  const owner = passcodeOwner(passcode);
  const lookup = passcodeLookup(societyId, passcode);
  if (owner === 'STAFF') {
    const row = await SocietyStaff.findOne({
      where: { societyId, passcodeLookup: lookup, status: { [Op.ne]: 'EXITED' } },
    });
    return row ? { type: 'STAFF', row } : null;
  }
  if (owner === 'HELP') {
    const row = await DomesticHelp.findOne({
      where: { societyId, passcodeLookup: lookup, status: { [Op.ne]: 'REJECTED' } },
    });
    return row ? { type: 'HELP', row } : null;
  }
  return null;
}

/** 8.23 lookup: exactly one of `qrPayload` / `passcode`; `404 CREDENTIAL_NOT_RECOGNISED` without detail, counted for the probe alert. */
export async function lookupPerson(
  ctx: Ctx,
  by: { qrPayload?: string; passcode?: string },
): Promise<PersonCardDto> {
  const person = await resolveCredential(societyIdOf(ctx), by);
  if (!person) {
    await countFailedLookup(ctx);
    throw credentialNotRecognised();
  }
  return (await personCards(ctx, [person]))[0]!;
}

// ------------------------------------------------------------------ inside now (8.23, 8.17 shape)
export async function insideNow(ctx: Ctx): Promise<InsideDto> {
  const societyId = societyIdOf(ctx);
  const visits = await StaffAttendance.findAll({
    where: { societyId, recordType: 'VISIT', outAt: null, voidedAt: null },
    order: [['inAt', 'DESC']],
    limit: LIMITS.insideMax,
  });
  const staffIds = visits.filter(v => v.staffId).map(v => v.staffId!);
  const helpIds = visits.filter(v => v.domesticHelpId).map(v => v.domesticHelpId!);
  const [staff, help, links, gates] = await Promise.all([
    staffIds.length
      ? SocietyStaff.findAll({ where: { societyId, id: { [Op.in]: staffIds } }, paranoid: false })
      : [],
    helpIds.length
      ? DomesticHelp.findAll({ where: { societyId, id: { [Op.in]: helpIds } }, paranoid: false })
      : [],
    helpIds.length
      ? DomesticHelpUnit.findAll({
          where: { societyId, domesticHelpId: { [Op.in]: helpIds }, status: 'ACTIVE' },
          attributes: ['domesticHelpId', 'unitId'],
        })
      : [],
    locationLabels(
      societyId,
      visits.map(v => v.inLocationNodeId),
    ),
  ]);
  const labels = await unitLabels(
    societyId,
    links.map(l => l.unitId),
  );
  const sById = new Map(staff.map(s => [s.id, s]));
  const hById = new Map(help.map(h => [h.id, h]));
  const out: InsideDto = { staff: [], help: [] };
  for (const v of visits) {
    const base = {
      visitId: v.id,
      inAt: v.inAt!.toISOString(),
      gate: v.inLocationNodeId ? (gates.get(v.inLocationNodeId) ?? null) : null,
    };
    if (v.personType === 'STAFF') {
      const s = sById.get(v.staffId!);
      if (!s) continue;
      out.staff.push({
        ...base,
        personType: 'STAFF',
        personId: s.id,
        name: s.name,
        label: s.category,
        photoFileId: s.photoFileId ?? null,
        units: [],
      } satisfies InsideRowDto);
    } else {
      const h = hById.get(v.domesticHelpId!);
      if (!h) continue;
      out.help.push({
        ...base,
        personType: 'HELP',
        personId: h.id,
        name: h.name,
        label: h.helpType,
        photoFileId: h.photoFileId ?? null,
        units: links.filter(l => l.domesticHelpId === h.id).map(l => labels.get(l.unitId) ?? ''),
      } satisfies InsideRowDto);
    }
  }
  return out;
}

// ------------------------------------------------------------------ check-in code (BR-20-33)
export async function currentCheckinCode(ctx: Ctx): Promise<{ payload: string; expiresAt: string }> {
  const societyId = societyIdOf(ctx);
  if (!(await staffSettings(societyId)).selfCheckInEnabled)
    throw new UnprocessableError(ERR.selfCheckinDisabled, 'Self check-in is turned off for this society');
  const at = now();
  return { payload: checkinCode(societyId, at), expiresAt: checkinExpiresAt(at).toISOString() };
}

// ------------------------------------------------------------------ entries (8.24)
export interface GateEntryInput {
  clientEventId: string;
  personType: PersonType;
  personId: number;
  method: GateMethod;
  direction: Direction;
  occurredAt?: string;
  locationNodeId?: number;
  overrideReason?: string;
}
export async function recordGateEntry(ctx: Ctx, body: GateEntryInput): Promise<VisitEventDto> {
  const societyId = societyIdOf(ctx);
  if (body.locationNodeId) await assertGateNode(societyId, body.locationNodeId);
  return staffTx(t =>
    lifecycle.recordVisit(
      ctx,
      {
        personType: body.personType,
        personId: body.personId,
        direction: body.direction,
        method: body.method,
        clientEventId: body.clientEventId.toLowerCase(),
        occurredAt: body.occurredAt ? new Date(body.occurredAt) : null,
        locationNodeId: body.locationNodeId ?? null,
        overrideReason: body.overrideReason?.trim() || null,
        recordedBy: userIdOf(ctx),
      },
      t,
    ),
  );
}
