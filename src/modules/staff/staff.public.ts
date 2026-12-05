import { Op, type Transaction } from 'sequelize';
import { logger } from '../../lib/logger';
import { registerQueue } from '../../lib/queue';
import { SocietyStaff } from '../../models';
import type { Ctx } from '../../types/context';
import { setGatePorts } from '../gate/gate.ports';
import { setHelpdeskPorts } from '../helpdesk/helpdesk.ports';
import { STAFF_QUEUE, type StaffCategory } from './staff.constants';
import { registerStaffExports } from './staff.exports';
import { staffHooks } from './staff.hooks';
import { registerStaffJobs } from './staff.jobs';
import { helpsForUnits } from './staff.me.service';
import { lifecycle } from './staff.lifecycle';
import { registerStaffTemplates } from './staff.notify.templates';
import { attendanceRegister, statsToday } from './staff.attendance.reports';
import { assertStaffPortsReady } from './staff.ports';
import { registerStaffPurge } from './staff.purge';
import { inSavepoint, societyIdOf } from './staff.shared';
import type {
  AssignableStaff,
  AttendanceRegisterRow,
  HelpForUnit,
  StaffSummary,
  StaffToday,
} from './staff.types';

export { staffHooks, lifecycle };

/**
 * Service API of module 20 for other modules (8.26). `staffDirectory` is the foundation's; the other bodies belong to the part named on each
 * function (all parts merged, no stubs remain). Signatures are fixed.
 */

// ------------------------------------------------------------------ modules 15 and 21: assignable staff (REAL)
export const staffDirectory = {
  /** ACTIVE, non-deleted staff, optionally by categories or a name / employee-code prefix (`q`, module 15's assignee picker). Name order. */
  async listAssignable(
    societyId: number,
    filters: { categories?: StaffCategory[]; q?: string } = {},
  ): Promise<AssignableStaff[]> {
    const where: Record<string | symbol, unknown> = { societyId, status: 'ACTIVE' };
    if (filters.categories?.length) where.category = { [Op.in]: filters.categories };
    const q = filters.q?.trim();
    if (q) {
      const like = `${q.replace(/[%_\\]/g, m => `\\${m}`)}%`;
      where[Op.or] = [{ name: { [Op.like]: like } }, { employeeCode: { [Op.like]: like } }];
    }
    const rows = await SocietyStaff.findAll({
      where,
      attributes: ['id', 'name', 'category', 'userId', 'employerType'],
      order: [
        ['name', 'ASC'],
        ['id', 'ASC'],
      ],
      limit: 500,
    });
    return rows.map(r => ({
      staffId: r.id,
      name: r.name,
      category: r.category,
      userId: r.userId ?? null,
      employerType: r.employerType,
    }));
  },
  /** One staff member of the society (any status, not deleted) or null. */
  async getSummary(societyId: number, staffId: number): Promise<StaffSummary | null> {
    const r = await SocietyStaff.findOne({
      where: { id: staffId, societyId },
      attributes: ['id', 'name', 'category', 'status', 'userId'],
    });
    return r
      ? { id: r.id, name: r.name, category: r.category, status: r.status, userId: r.userId ?? null }
      : null;
  },
};

// ------------------------------------------------------------------ module 24 dashboard and reports (20.3)
export const staffStats = {
  /** 20.3: counts of one society-local date (8.26). */
  async today(societyId: number, date: string): Promise<StaffToday> {
    return statsToday(societyId, date);
  },
};
export const staffReports = {
  /**
   * 20.3: the monthly attendance register (8.26): the 8.17 summary rows plus `maskedMobile`; `limit` 1–1000; throws module 17's
   * `ReadTimeoutError` after `deadlineMs`; `buildingIds` accepted and ignored; reads the replica when `replica`.
   */
  async attendanceRegister(
    societyId: number,
    q: { month: string; category?: StaffCategory; employerType?: 'SOCIETY' | 'AGENCY'; vendorId?: number },
    opts: {
      page: number;
      limit: number;
      sortBy: 'name' | 'category' | 'presentShifts' | 'absentShifts' | 'workedMinutes';
      sortDir: 'asc' | 'desc';
      buildingIds?: number[];
      deadlineMs: number;
      replica?: boolean;
    },
  ): Promise<{
    rows: AttendanceRegisterRow[];
    total: number;
    totals?: { scheduledShifts: number; presentShifts: number; absentShifts: number; onLeaveShifts: number };
  }> {
    return attendanceRegister(societyId, q, opts);
  },
};

// ------------------------------------------------------------------ module 25 resident home (20.4)
export const helps = {
  /** 20.4: ACTIVE links of the units with today's state (8.26). */
  async forUnits(societyId: number, unitIds: number[]): Promise<HelpForUnit[]> {
    return helpsForUnits(societyId, unitIds);
  },
};

// ------------------------------------------------------------------ module 17 guard duty (BR-20-35; wrapper REAL, core 20.4)
export const staffAttendance = {
  /**
   * BR-20-35: when a staff row of the society has `userId`, records a `GUARD_SHIFT` visit through `lifecycle.recordVisit` inside a SAVEPOINT of
   * module 17's transaction. Never throws: errors are logged and null is returned (module 17 must not fail on this).
   */
  async recordGuardDuty(
    ctx: Ctx,
    input: {
      userId: number;
      direction: 'IN' | 'OUT';
      at: Date;
      clientEventId: string | null;
      locationNodeId?: number | null;
    },
    t: Transaction,
  ): Promise<{ visitId: number } | null> {
    try {
      const societyId = societyIdOf(ctx);
      const staff = await SocietyStaff.findOne({
        where: { societyId, userId: input.userId, status: { [Op.ne]: 'EXITED' } },
        attributes: ['id'],
        transaction: t,
      });
      const clientEventId = input.clientEventId;
      if (!staff || !clientEventId) return null;
      const r = await inSavepoint(t, () =>
        lifecycle.recordVisit(
          ctx,
          {
            personType: 'STAFF',
            personId: staff.id,
            direction: input.direction,
            method: 'GUARD_SHIFT',
            clientEventId,
            occurredAt: input.at,
            locationNodeId: input.locationNodeId ?? null,
            recordedBy: input.userId,
          },
          t,
        ),
      );
      return { visitId: r.visitId };
    } catch (err) {
      logger.warn({ err, userId: input.userId }, 'staff recordGuardDuty failed (ignored)');
      return null;
    }
  },
};

/**
 * Start-up hook (call after `registerSocieties()`, `registerSocietySetup()`, `registerResidents()`, `registerCommunication()`, `registerGate()`
 * and `registerHelpdesk()`; done in `server.ts`, `worker.ts` and `npm run seed`): port guard, templates, export provider, purge handler (order
 * 200), module 17 `StaffPort` (`onBlacklistChanged`, `recordGuardDuty`), module 15 `staffDirectory`, queue `staff` and its jobs. Idempotent.
 */
export function registerStaff(): void {
  assertStaffPortsReady();
  registerStaffTemplates();
  registerStaffExports();
  registerStaffPurge();
  setGatePorts({
    staff: {
      onBlacklistChanged: (t, societyId, input) => staffHooks.onBlacklistChanged(t, societyId, input),
      recordGuardDuty: async (ctx, input, t) => {
        await staffAttendance.recordGuardDuty(ctx, input, t);
      },
    },
  });
  setHelpdeskPorts({
    staffDirectory: {
      async getSummary(societyId: number, staffId: number) {
        const s = await staffDirectory.getSummary(societyId, staffId);
        return s
          ? {
              id: s.id,
              name: s.name,
              status: s.status === 'ACTIVE' ? 'ACTIVE' : 'INACTIVE',
              userId: s.userId,
            }
          : null;
      },
      listAssignable: (societyId: number, o?: { q?: string }) =>
        staffDirectory.listAssignable(societyId, { q: o?.q }),
    } as never,
  });
  registerQueue(
    STAFF_QUEUE,
    'Staff: absence alerts, auto-close, verification expiry, link reconcile, ratings, retention, exports',
    4,
  );
  registerStaffJobs();
}
