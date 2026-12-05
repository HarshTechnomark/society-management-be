import { Op, type Transaction } from 'sequelize';
import {
  DomesticHelp,
  DomesticHelpUnit,
  SocietyStaff,
  StaffAttendance,
  StaffShift,
  StaffVerification,
} from '../../models';
import { now } from '../../lib/clock';
import type { PersonType } from './staff.constants';
import { qrPayload, decryptPasscode } from './staff.credentials';
import { staffPorts } from './staff.ports';
import { isLate, maskMobile, ratingAvgText, shiftAttendance, workedMinutesOf } from './staff.rules';
import { insideSets, locationLabels, openLinksOf, unitLabels, userNames } from './staff.shared';
import { hhmm } from './staff.time';
import type {
  AbsenceDto,
  CredentialDto,
  CurrentVerificationDto,
  HelpItemDto,
  LeaveDto,
  LinkDto,
  ReviewItemDto,
  ScheduleDto,
  ShiftDto,
  StaffDto,
  StaffItemDto,
  VerificationDto,
  VisitDto,
} from './staff.types';

/**
 * Mappers of the RESPONSE CONTRACT (README). Batch loaders take a page of rows and fetch their extras in one query each. Phones are masked unless
 * the caller passes `reveal: true` (BR-20-55: an admin with `residents.contacts.view` and `reveal=contacts`, a resident with an ACTIVE link, the
 * staff member's own record). Instants are ISO strings, dates `YYYY-MM-DD`, times `HH:mm`.
 */
const iso = (d: Date | null | undefined): string | null => (d ? new Date(d).toISOString() : null);
const phone = (m: string | null | undefined, reveal: boolean): string | null =>
  reveal ? (m ?? null) : maskMobile(m);

// ------------------------------------------------------------------ staff (8.2, 8.3)
/** 8.2 items: one batch for `login` (module 03), `insideNow` and `vendor` (module 21 port). */
export async function staffItemDtos(
  societyId: number,
  rows: readonly SocietyStaff[],
  o: { reveal?: boolean; t?: Transaction } = {},
): Promise<StaffItemDto[]> {
  const userIds = rows.filter(r => r.userId).map(r => r.userId!);
  const [logins, inside] = await Promise.all([
    staffPorts().memberships.loginStatus(societyId, userIds, o.t),
    insideSets(
      societyId,
      'STAFF',
      rows.map(r => r.id),
      o.t,
    ),
  ]);
  const vendorIds = [...new Set(rows.filter(r => r.vendorId).map(r => r.vendorId!))];
  const vendors = new Map<number, { id: number; name: string }>();
  for (const id of vendorIds) {
    const v = await staffPorts().vendors.get(societyId, id);
    if (v) vendors.set(id, { id: v.id, name: v.name });
  }
  return rows.map(r => {
    const login = r.userId ? logins.get(r.userId) : undefined;
    return {
      id: r.id,
      employeeCode: r.employeeCode ?? null,
      name: r.name,
      mobile: phone(r.mobile, !!o.reveal),
      category: r.category,
      designation: r.designation ?? null,
      employerType: r.employerType,
      vendor: r.vendorId ? (vendors.get(r.vendorId) ?? { id: r.vendorId, name: '' }) : null,
      status: r.status,
      joiningDate: r.joiningDate,
      verificationStatus: r.verificationStatus,
      photoFileId: r.photoFileId ?? null,
      login: login ? { roleKey: r.loginRoleKey ?? null, status: login.status } : null,
      insideNow: inside.has(r.id),
      version: r.version,
    };
  });
}
/** 8.3 `201` / PATCH / state actions: the item plus the profile fields. */
export async function staffDto(
  societyId: number,
  row: SocietyStaff,
  o: { reveal?: boolean; t?: Transaction } = {},
): Promise<StaffDto> {
  const [item] = await staffItemDtos(societyId, [row], o);
  return {
    ...item!,
    gender: row.gender ?? null,
    dateOfBirth: row.dateOfBirth ?? null,
    agencyStaffRef: row.agencyStaffRef ?? null,
    defaultShiftName: row.defaultShiftName ?? null,
    defaultShiftStart: hhmm(row.defaultShiftStart),
    defaultShiftEnd: hhmm(row.defaultShiftEnd),
    weeklyOffMask: row.weeklyOffMask,
    emergencyContactName: row.emergencyContactName ?? null,
    emergencyContactMobile: phone(row.emergencyContactMobile, !!o.reveal),
    address: row.address ?? null,
    notes: row.notes ?? null,
    qrVersion: row.qrVersion,
  };
}

// ------------------------------------------------------------------ credentials (8.7)
/** 8.7: the clear passcode (decrypted) and the current QR payload. Callers audit the read and declare `noSupportAccess`. */
export function credentialDto(
  societyId: number,
  personType: PersonType,
  row: { id: number; passcodeEnc: Buffer; qrVersion: number },
): CredentialDto {
  return {
    personType,
    personId: row.id,
    passcode: decryptPasscode(societyId, row.passcodeEnc),
    qrPayload: qrPayload(societyId, personType, row.id, row.qrVersion),
    qrVersion: row.qrVersion,
  };
}

// ------------------------------------------------------------------ verifications (8.4 / 8.9 current, 8.15)
/** Current records per person (`isCurrent = 1`), ordered by type. */
export async function currentVerifications(
  societyId: number,
  personType: PersonType,
  personId: number,
  t?: Transaction,
): Promise<CurrentVerificationDto[]> {
  const rows = await StaffVerification.findAll({
    where: {
      societyId,
      personType,
      isCurrent: true,
      ...(personType === 'STAFF' ? { staffId: personId } : { domesticHelpId: personId }),
    },
    order: [
      ['verificationType', 'ASC'],
      ['id', 'DESC'],
    ],
    transaction: t,
  });
  return rows.map(r => ({
    id: r.id,
    verificationType: r.verificationType,
    status: r.status,
    expiresOn: r.expiresOn ?? null,
  }));
}
export async function verificationDtos(
  societyId: number,
  rows: readonly StaffVerification[],
  t?: Transaction,
): Promise<VerificationDto[]> {
  const staffIds = rows.filter(r => r.staffId).map(r => r.staffId!);
  const helpIds = rows.filter(r => r.domesticHelpId).map(r => r.domesticHelpId!);
  const [staff, helpsRows] = await Promise.all([
    staffIds.length
      ? SocietyStaff.findAll({
          where: { societyId, id: { [Op.in]: staffIds } },
          attributes: ['id', 'name'],
          paranoid: false,
          transaction: t,
        })
      : [],
    helpIds.length
      ? DomesticHelp.findAll({
          where: { societyId, id: { [Op.in]: helpIds } },
          attributes: ['id', 'name'],
          paranoid: false,
          transaction: t,
        })
      : [],
  ]);
  const sName = new Map(staff.map(s => [s.id, s.name]));
  const hName = new Map(helpsRows.map(h => [h.id, h.name]));
  return rows.map(r => {
    const personId = Number(r.personType === 'STAFF' ? r.staffId : r.domesticHelpId);
    return {
      id: r.id,
      personType: r.personType,
      personId,
      personName: (r.personType === 'STAFF' ? sName.get(personId) : hName.get(personId)) ?? '',
      verificationType: r.verificationType,
      status: r.status,
      idDocumentType: r.idDocumentType ?? null,
      idLast4: r.idLast4 ?? null,
      title: r.title ?? null,
      policeStation: r.policeStation ?? null,
      referenceNo: r.referenceNo ?? null,
      submittedOn: r.submittedOn,
      verifiedOn: r.verifiedOn ?? null,
      expiresOn: r.expiresOn ?? null,
      documentFileId: r.documentFileId ?? null,
      backFileId: r.backFileId ?? null,
      rejectionReason: r.rejectionReason ?? null,
      submittedVia: r.submittedVia,
      isCurrent: !!r.isCurrent,
      version: r.version,
    };
  });
}
export const verificationDto = async (societyId: number, row: StaffVerification, t?: Transaction) =>
  (await verificationDtos(societyId, [row], t))[0]!;

// ------------------------------------------------------------------ domestic help (8.9, 8.11)
export const scheduleOf = (l: DomesticHelpUnit): ScheduleDto => ({
  workDaysMask: l.workDaysMask,
  slot1From: hhmm(l.slot1From)!,
  slot1To: hhmm(l.slot1To)!,
  slot2From: hhmm(l.slot2From),
  slot2To: hhmm(l.slot2To),
});
/** 8.9 items: non-ended links with unit labels and `insideNow` in one batch. */
export async function helpItemDtos(
  societyId: number,
  rows: readonly DomesticHelp[],
  o: { reveal?: boolean; t?: Transaction } = {},
): Promise<HelpItemDto[]> {
  const ids = rows.map(r => r.id);
  const [links, inside] = await Promise.all([
    openLinksOf(societyId, ids, o.t),
    insideSets(societyId, 'HELP', ids, o.t),
  ]);
  const labels = await unitLabels(
    societyId,
    [...links.values()].flat().map(l => l.unitId),
    o.t,
  );
  return rows.map(r => ({
    id: r.id,
    name: r.name,
    mobile: phone(r.mobile, !!o.reveal),
    helpType: r.helpType,
    status: r.status,
    verificationStatus: r.verificationStatus,
    photoFileId: r.photoFileId ?? null,
    ratingAvg: ratingAvgText(r.ratingAvgX100),
    ratingCount: r.ratingCount,
    units: (links.get(r.id) ?? []).map(l => ({
      linkId: l.id,
      unitId: l.unitId,
      unitLabel: labels.get(l.unitId) ?? '',
      status: l.status,
    })),
    insideNow: inside.has(r.id),
    version: r.version,
  }));
}
/** 8.11 admin link shape. */
export async function linkDtos(
  societyId: number,
  rows: readonly DomesticHelpUnit[],
  t?: Transaction,
): Promise<LinkDto[]> {
  const labels = await unitLabels(
    societyId,
    rows.map(r => r.unitId),
    t,
  );
  return rows.map(l => ({
    linkId: l.id,
    domesticHelpId: l.domesticHelpId,
    unitId: l.unitId,
    unitLabel: labels.get(l.unitId) ?? '',
    status: l.status,
    schedule: scheduleOf(l),
    notifyOnEntry: !!l.notifyOnEntry,
    notifyOnExit: !!l.notifyOnExit,
    absenceAlert: !!l.absenceAlert,
    absenceGraceMinutes: l.absenceGraceMinutes ?? null,
    startDate: l.startDate,
    endDate: l.endDate ?? null,
    endReason: l.endReason ?? null,
    addedVia: l.addedVia,
    version: l.version,
  }));
}
export const linkDto = async (societyId: number, row: DomesticHelpUnit, t?: Transaction) =>
  (await linkDtos(societyId, [row], t))[0]!;
/** 8.14 admin review items (with the unit; residents never see it). */
export async function reviewDtos(
  societyId: number,
  rows: readonly DomesticHelpUnit[],
  t?: Transaction,
): Promise<ReviewItemDto[]> {
  const helpIds = [...new Set(rows.map(r => r.domesticHelpId))];
  const [labels, names] = await Promise.all([
    unitLabels(
      societyId,
      rows.map(r => r.unitId),
      t,
    ),
    helpIds.length
      ? DomesticHelp.findAll({
          where: { societyId, id: { [Op.in]: helpIds } },
          attributes: ['id', 'name'],
          paranoid: false,
          transaction: t,
        })
      : [],
  ]);
  const helpName = new Map(names.map(h => [h.id, h.name]));
  return rows
    .filter(r => r.reviewStatus && r.ratingStars)
    .map(r => ({
      linkId: r.id,
      domesticHelpId: r.domesticHelpId,
      helpName: helpName.get(r.domesticHelpId) ?? '',
      unitLabel: labels.get(r.unitId) ?? '',
      ratingStars: r.ratingStars!,
      reviewText: r.reviewText ?? null,
      reviewStatus: r.reviewStatus!,
      reviewedAt: iso(r.reviewedAt),
      reviewModerationNote: r.reviewModerationNote ?? null,
      version: r.version,
    }));
}
/** 8.13 absence rows (help LEAVE records); `viewerUserId` adds `reportedByMe` (resident views). */
export function absenceDtos(rows: readonly StaffAttendance[], viewerUserId?: number | null): AbsenceDto[] {
  return rows.map(r => ({
    id: r.id,
    domesticHelpId: Number(r.domesticHelpId),
    fromDate: r.leaveFrom!,
    toDate: r.leaveTo!,
    leaveStatus: r.leaveStatus!,
    reason: r.leaveReason ?? null,
    ...(viewerUserId !== undefined ? { reportedByMe: !!viewerUserId && r.requestedBy === viewerUserId } : {}),
  }));
}

// ------------------------------------------------------------------ roster (8.16)
/** 8.16 rows with the staff name / category and `attendance` (matched non-void visits read in one batch). */
export async function shiftDtos(
  societyId: number,
  rows: readonly StaffShift[],
  lateGraceMinutes: number,
  t?: Transaction,
): Promise<ShiftDto[]> {
  if (!rows.length) return [];
  const staffIds = [...new Set(rows.map(r => r.staffId))];
  const [staff, visits] = await Promise.all([
    SocietyStaff.findAll({
      where: { societyId, id: { [Op.in]: staffIds } },
      attributes: ['id', 'name', 'category'],
      paranoid: false,
      transaction: t,
    }),
    StaffAttendance.findAll({
      where: {
        societyId,
        recordType: 'VISIT',
        staffShiftId: { [Op.in]: rows.map(r => r.id) },
        voidedAt: null,
      },
      attributes: ['id', 'staffShiftId', 'inAt', 'lateMinutes'],
      transaction: t,
    }),
  ]);
  const byId = new Map(staff.map(s => [s.id, s]));
  const byShift = new Map<number, { inAt: Date; lateMinutes: number | null }[]>();
  for (const v of visits)
    byShift.set(v.staffShiftId!, [
      ...(byShift.get(v.staffShiftId!) ?? []),
      { inAt: v.inAt!, lateMinutes: v.lateMinutes ?? null },
    ]);
  const at = now();
  return rows.map(r => ({
    id: r.id,
    staffId: r.staffId,
    staffName: byId.get(r.staffId)?.name ?? '',
    category: byId.get(r.staffId)?.category ?? 'OTHER',
    dutyDate: r.dutyDate,
    shiftName: r.shiftName,
    startTime: hhmm(r.startTime)!,
    endTime: hhmm(r.endTime)!,
    startAt: iso(r.startAt)!,
    endAt: iso(r.endAt)!,
    locationNodeId: r.locationNodeId ?? null,
    postLabel: r.postLabel ?? null,
    status: r.status,
    attendance: shiftAttendance(r, byShift.get(r.id) ?? [], at, lateGraceMinutes),
    note: r.note ?? null,
    cancelReason: r.cancelReason ?? null,
    version: r.version,
  }));
}

// ------------------------------------------------------------------ attendance (8.17)
/** 8.17 register items: person names, gate labels and the matched shift in one batch. */
export async function visitDtos(
  societyId: number,
  rows: readonly StaffAttendance[],
  lateGraceMinutes: number,
  t?: Transaction,
): Promise<VisitDto[]> {
  if (!rows.length) return [];
  const staffIds = rows.filter(r => r.staffId).map(r => r.staffId!);
  const helpIds = rows.filter(r => r.domesticHelpId).map(r => r.domesticHelpId!);
  const shiftIds = rows.filter(r => r.staffShiftId).map(r => r.staffShiftId!);
  const [staff, helpRows, shifts, gates] = await Promise.all([
    staffIds.length
      ? SocietyStaff.findAll({
          where: { societyId, id: { [Op.in]: staffIds } },
          attributes: ['id', 'name'],
          paranoid: false,
          transaction: t,
        })
      : [],
    helpIds.length
      ? DomesticHelp.findAll({
          where: { societyId, id: { [Op.in]: helpIds } },
          attributes: ['id', 'name'],
          paranoid: false,
          transaction: t,
        })
      : [],
    shiftIds.length
      ? StaffShift.findAll({
          where: { societyId, id: { [Op.in]: shiftIds } },
          attributes: ['id', 'shiftName', 'startTime'],
          transaction: t,
        })
      : [],
    locationLabels(
      societyId,
      rows.map(r => r.inLocationNodeId),
    ),
  ]);
  const sName = new Map(staff.map(s => [s.id, s.name]));
  const hName = new Map(helpRows.map(h => [h.id, h.name]));
  const shiftById = new Map(shifts.map(s => [s.id, s]));
  return rows.map(r => {
    const personId = Number(r.personType === 'STAFF' ? r.staffId : r.domesticHelpId);
    const sh = r.staffShiftId ? shiftById.get(r.staffShiftId) : undefined;
    return {
      id: r.id,
      personType: r.personType,
      personId,
      name: (r.personType === 'STAFF' ? sName.get(personId) : hName.get(personId)) ?? '',
      workDate: r.workDate!,
      inAt: iso(r.inAt)!,
      outAt: iso(r.outAt),
      inMethod: r.inMethod!,
      outMethod: r.outMethod ?? null,
      gate: r.inLocationNodeId ? (gates.get(r.inLocationNodeId) ?? null) : null,
      shift: sh ? { id: sh.id, shiftName: sh.shiftName, startTime: hhmm(sh.startTime)! } : null,
      lateMinutes: r.lateMinutes ?? null,
      isLate: isLate(r.lateMinutes, lateGraceMinutes),
      workedMinutes: workedMinutesOf(r.inAt!, r.outAt ?? null),
      missingExit: !!r.missingExit,
      isOfflineCapture: !!r.isOfflineCapture,
      overrideReason: r.overrideReason ?? null,
      correctionReason: r.correctionReason ?? null,
      voided: !!r.voidedAt,
      version: r.version,
    };
  });
}

// ------------------------------------------------------------------ leave (8.18)
/**
 * 8.18 items: names of the person, requester and decider, and `affectedShifts` = shifts this leave moves or would move:
 * PENDING full-day staff leave → DRAFT / PUBLISHED shifts in the range that approval would set ON_LEAVE (read-only, same
 * selection as approval); every other status → shifts carrying this `leaveId`.
 */
export async function leaveDtos(
  societyId: number,
  rows: readonly StaffAttendance[],
  t?: Transaction,
): Promise<LeaveDto[]> {
  if (!rows.length) return [];
  const staffIds = rows.filter(r => r.staffId).map(r => r.staffId!);
  const helpIds = rows.filter(r => r.domesticHelpId).map(r => r.domesticHelpId!);
  const [staff, helpRows, users, affected] = await Promise.all([
    staffIds.length
      ? SocietyStaff.findAll({
          where: { societyId, id: { [Op.in]: staffIds } },
          attributes: ['id', 'name'],
          paranoid: false,
          transaction: t,
        })
      : [],
    helpIds.length
      ? DomesticHelp.findAll({
          where: { societyId, id: { [Op.in]: helpIds } },
          attributes: ['id', 'name'],
          paranoid: false,
          transaction: t,
        })
      : [],
    userNames(
      rows.flatMap(r => [r.requestedBy, r.decidedBy]),
      t,
    ),
    StaffShift.findAll({
      where: { societyId, leaveId: { [Op.in]: rows.map(r => r.id) } },
      attributes: ['leaveId'],
      transaction: t,
    }),
  ]);
  const pending = rows.filter(
    r => r.leaveStatus === 'PENDING' && r.personType === 'STAFF' && r.staffId && !r.isHalfDay,
  );
  const wouldMove = pending.length
    ? await StaffShift.findAll({
        where: {
          societyId,
          staffId: { [Op.in]: [...new Set(pending.map(r => r.staffId!))] },
          status: { [Op.in]: ['DRAFT', 'PUBLISHED'] },
          dutyDate: {
            [Op.between]: [
              pending.reduce((m, r) => (r.leaveFrom! < m ? r.leaveFrom! : m), pending[0].leaveFrom!),
              pending.reduce((m, r) => (r.leaveTo! > m ? r.leaveTo! : m), pending[0].leaveTo!),
            ],
          },
        },
        attributes: ['staffId', 'dutyDate'],
        transaction: t,
      })
    : [];
  const sName = new Map(staff.map(s => [s.id, s.name]));
  const hName = new Map(helpRows.map(h => [h.id, h.name]));
  const count = new Map<number, number>();
  for (const s of affected) count.set(s.leaveId!, (count.get(s.leaveId!) ?? 0) + 1);
  for (const r of pending)
    count.set(
      r.id,
      wouldMove.filter(
        s => s.staffId === r.staffId && s.dutyDate! >= r.leaveFrom! && s.dutyDate! <= r.leaveTo!,
      ).length,
    );
  return rows.map(r => {
    const personId = Number(r.personType === 'STAFF' ? r.staffId : r.domesticHelpId);
    return {
      id: r.id,
      personType: r.personType,
      personId,
      name: (r.personType === 'STAFF' ? sName.get(personId) : hName.get(personId)) ?? '',
      leaveType: r.leaveType!,
      leaveFrom: r.leaveFrom!,
      leaveTo: r.leaveTo!,
      isHalfDay: !!r.isHalfDay,
      leaveDays: String(r.leaveDays ?? '0.0'),
      leaveStatus: r.leaveStatus!,
      leaveReason: r.leaveReason ?? null,
      requestedVia: r.requestedVia ?? null,
      requestedByName: r.requestedBy ? (users.get(r.requestedBy) ?? null) : null,
      decidedByName: r.decidedBy ? (users.get(r.decidedBy) ?? null) : null,
      decidedAt: iso(r.decidedAt),
      decisionNote: r.decisionNote ?? null,
      affectedShifts: count.get(r.id) ?? 0,
      createdAt: iso(r.createdAt)!,
      version: r.version,
    };
  });
}
