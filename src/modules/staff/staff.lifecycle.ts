import type { Transaction } from 'sequelize';
import type { DomesticHelpUnit, StaffAttendance } from '../../models';
import type { Ctx } from '../../types/context';
import type { AddedVia, Direction, EndReason, PersonType, VisitMethod } from './staff.constants';
import type { Schedule } from './staff.rules';
import { createHelpAbsenceCore, createLinkCore, endLinkCore } from './staff.helps.core';
import { monthSummary as monthSummaryRows } from './staff.attendance.reports';
import { recordVisitCore } from './staff.presence.service';
import type { SummaryRowDto, VisitEventDto } from './staff.types';

/**
 * The seams between the parts (signatures fixed by the foundation; bodies owned by the part named on each function). A part that needs another
 * part's seam before it merges tests with `vi.spyOn(lifecycle, '…')`. Rules for the bodies: run inside the caller's transaction `t`; lock rows
 * before changing them (help before links, BR-20-16); audit in `t`; notify / emit / `touchReports` only after commit.
 */
export interface LinkInput extends Schedule {
  unitId: number;
  notifyOnEntry?: boolean;
  notifyOnExit?: boolean;
  absenceAlert?: boolean;
  absenceGraceMinutes?: number | null;
}
export interface RecordVisitInput {
  personType: PersonType;
  personId: number;
  direction: Direction;
  method: VisitMethod;
  clientEventId: string;
  occurredAt?: Date | null;
  locationNodeId?: number | null;
  overrideReason?: string | null;
  /** The recording user (guard, staff member, or the guard of a console shift). */
  recordedBy: number | null;
}

export const lifecycle = {
  /**
   * 20.2: link a help (row already locked by the caller) to a flat: BR-20-15 status (INACTIVE help → ACTIVE), BR-20-16 limits (`linkCounts`),
   * BR-20-18 schedule, insert with `addedVia` / `addedByUserId`, audit `staff.help_link.created`, realtime `staff.help.changed` to the unit after
   * commit. Used by admin `POST /domestic-help` / `/:id/links` (20.2) and resident `POST /me/domestic-help` (20.4).
   */
  async createLink(
    ctx: Ctx,
    helpId: number,
    input: LinkInput,
    o: { addedVia: AddedVia; addedByUserId: number },
    t: Transaction,
  ): Promise<DomesticHelpUnit> {
    return createLinkCore(ctx, helpId, input, o, t);
  },
  /**
   * 20.2: end a PENDING_APPROVAL or ACTIVE link (`endReason`, `endDate` = today, `endedByUserId` = caller or null for jobs), BR-20-19 (last
   * non-ended link of an ACTIVE help → INACTIVE, audit `staff.help.inactivated`), audit `staff.help_link.ended`, realtime and
   * `staff.help_link_ended` to the other residing residents after commit. Used by 20.2 (admin end, delete, reconcile) and 20.4 (resident end).
   */
  async endLink(
    ctx: Ctx,
    linkId: number,
    o: { endReason: EndReason; endedByUserId: number | null; notifyOthers: boolean },
    t: Transaction,
  ): Promise<DomesticHelpUnit> {
    return endLinkCore(ctx, linkId, o, t);
  },
  /**
   * 20.2: BR-20-37 help absence (APPROVED at creation, range and overlap rules, audit `staff.help_absence.created`, after commit
   * `staff.help_absence_intimated` to residing residents of the OTHER active linked units, never naming the reporting unit). Admin route
   * (20.2, `requestedVia 'ADMIN'`) and resident route (20.4, `requestedVia 'RESIDENT'`, `reportedForUnitId` = link unit).
   */
  async createHelpAbsence(
    ctx: Ctx,
    helpId: number,
    input: {
      fromDate: string;
      toDate: string;
      reason?: string | null;
      reportedForUnitId: number | null;
      requestedVia: 'ADMIN' | 'RESIDENT';
    },
    t: Transaction,
  ): Promise<StaffAttendance> {
    return createHelpAbsenceCore(ctx, helpId, input, t);
  },
  /**
   * 20.4: BR-20-24 … BR-20-31 core of a gate IN / OUT, a self check-in (`SELF_QR`) and a guard duty event (`GUARD_SHIFT`): person lock, replay by
   * `clientEventId`, status / blacklist / links / verification for IN, direction, time, shift match, write, audit; notifications, realtime and
   * `touchReports` after commit. Blocked attempts (BR-20-27) write their audit in a separate transaction and throw `422 PERSON_BLACKLISTED`.
   */
  async recordVisit(ctx: Ctx, input: RecordVisitInput, t: Transaction): Promise<VisitEventDto> {
    return recordVisitCore(ctx, input, t);
  },
  /**
   * 20.3: BR-20-44 month summary rows (non-void rows only) for the given staff (all non-deleted staff of the society when `staffIds` is omitted),
   * built with `rules.summarise`. Used by `GET /staff/attendance/summary` and `/work/staff/attendance` (20.3), the staff detail `thisMonth`
   * (20.1) and `staffReports.attendanceRegister` (20.3).
   */
  async monthSummary(
    societyId: number,
    month: string,
    o: { staffIds?: number[]; lateGraceMinutes?: number } = {},
  ): Promise<SummaryRowDto[]> {
    return monthSummaryRows(societyId, month, o);
  },
};
