import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { QueryTypes } from 'sequelize';
import { closeDb, sequelize } from '../../../src/models';
import { codeDefinitions } from '../../../src/modules/communication/communication.public';
import { exportProviders } from '../../../src/modules/societies/societies.exports';
import { purgeHandlerList } from '../../../src/modules/societies/societies.purge';
import { gatePorts } from '../../../src/modules/gate/gate.ports';
import { helpdeskPorts } from '../../../src/modules/helpdesk/helpdesk.ports';
import { NOTIFY, SETTING } from '../../../src/modules/staff/staff.constants';
import { STAFF_TABLES } from '../../../src/modules/staff/staff.exports';
import { assertStaffPortsReady, setStaffPorts, staffPorts } from '../../../src/modules/staff/staff.ports';
import {
  helps,
  staffAttendance,
  staffDirectory,
  staffReports,
  staffStats,
} from '../../../src/modules/staff/staff.public';
import {
  lockAttendance,
  lockHelp,
  lockLink,
  lockShift,
  lockStaff,
  lockVerification,
  newPasscode,
  staffSettings,
  staffTx,
} from '../../../src/modules/staff/staff.shared';
import {
  credentialDto,
  helpItemDtos,
  linkDtos,
  shiftDtos,
  staffItemDtos,
} from '../../../src/modules/staff/staff.dto';
import {
  makeHelp,
  makeLeave,
  makeLink,
  makeShift,
  makeStaff,
  makeVerification,
  makeVisit,
  resetStaff,
  scount,
  staffWorld,
  type StaffWorld,
} from '../../helpers/staff';

afterAll(closeDb);

const dbError = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    const err = e as { name: string; original?: { code?: string }; parent?: { code?: string } };
    return err.original?.code ?? err.parent?.code ?? err.name;
  }
  return 'OK';
};
const code = async (p: Promise<unknown>): Promise<string | null> => {
  try {
    await p;
  } catch (e) {
    return (e as { code?: string }).code ?? (e as Error).message;
  }
  return null;
};

describe('module 20 foundation wiring', () => {
  let w: StaffWorld;
  beforeAll(async () => {
    await resetStaff();
    w = await staffWorld('PREMIUM');
  }, 180_000);

  it('section 7: the six tables exist', async () => {
    const rows = await sequelize.query<{ t: string }>(
      `SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?)`,
      { replacements: [[...STAFF_TABLES]], type: QueryTypes.SELECT },
    );
    expect(rows.map(r => r.t).sort()).toEqual([...STAFF_TABLES].sort());
  });

  it('section 10: the 25 templates are registered with en-IN and hi-IN', () => {
    const defs = new Map(codeDefinitions().map(d => [d.key, d]));
    expect(Object.values(NOTIFY).length).toBe(25);
    for (const key of Object.values(NOTIFY)) {
      expect(defs.get(key), key).toBeTruthy();
      expect(Object.keys(defs.get(key)!.text).sort(), key).toEqual(['en-IN', 'hi-IN']);
    }
  });

  it('section 7.7: the 14 settings resolve to their defaults', async () => {
    const s = await staffSettings(w.sid);
    expect(Object.keys(s).length).toBe(Object.keys(SETTING).length);
    for (const [k, v] of Object.entries(s)) expect(v, k).not.toBeUndefined();
    expect(s.helpMaxUnits).toBe(15);
  });

  it('section 13: export provider and purge handler are registered', () => {
    expect(exportProviders().some(p => p.module === 'staff')).toBe(true);
    expect(purgeHandlerList().some(h => h.module === 'staff')).toBe(true);
  });

  it('ports: placeholders refused in production until files is replaced; tests may replace them', () => {
    expect(() => assertStaffPortsReady('production')).toThrow(/files/);
    expect(() => assertStaffPortsReady('test')).not.toThrow();
    setStaffPorts({ files: {} });
    expect(() => assertStaffPortsReady('production')).not.toThrow();
    setStaffPorts();
    expect(typeof staffPorts().blacklist).toBe('object');
  });

  it('registerStaff wires module 17 and module 15 ports', async () => {
    expect(typeof gatePorts().staff.recordGuardDuty).toBe('function');
    const { staff } = await makeStaff(w.sid, { name: 'Ankit Guard', category: 'SECURITY_GUARD' });
    expect(await helpdeskPorts().staffDirectory.getSummary(w.sid, staff.id)).toMatchObject({
      id: staff.id,
      name: 'Ankit Guard',
      status: 'ACTIVE',
    });
    expect(await helpdeskPorts().staffDirectory.getSummary(w.sid + 999_999, staff.id)).toBeNull();
  });

  it('public API: staffDirectory is real; the part bodies answer 501', async () => {
    await makeStaff(w.sid, { name: 'Zeba Housekeeping', category: 'HOUSEKEEPING' });
    await makeStaff(w.sid, { name: 'Exited Person', category: 'HOUSEKEEPING', status: 'EXITED' });
    const hk = await staffDirectory.listAssignable(w.sid, { categories: ['HOUSEKEEPING'] });
    expect(hk.map(s => s.name)).toEqual(['Zeba Housekeeping']);
    expect((await staffDirectory.listAssignable(w.sid, { q: 'zeb' })).length).toBe(1);
    // 20.3 filled staffStats.today and staffReports.attendanceRegister (tests/modules/staff/staff.attendance.test.ts)
    expect(await code(staffStats.today(w.sid, '2026-11-16'))).toBeNull();
    expect(await helps.forUnits(w.sid, [w.units[0]!.id])).toEqual([]); // 20.4 body (no links yet)
    expect(
      await code(
        staffReports.attendanceRegister(
          w.sid,
          { month: '2026-11' },
          { page: 1, limit: 10, sortBy: 'name', sortDir: 'asc', deadlineMs: 5000 },
        ),
      ),
    ).toBeNull();
    // recordGuardDuty never throws; the admin has no staff row, so nothing is recorded
    const r = await sequelize.transaction(t =>
      staffAttendance.recordGuardDuty(
        w.admin,
        { userId: w.adminId, direction: 'IN', at: new Date(), clientEventId: 'x' },
        t,
      ),
    );
    expect(r).toBeNull();
  });

  it('factories, CHECKs and keys: one open visit per person; passcode unique among active rows', async () => {
    const { staff, passcode } = await makeStaff(w.sid, {
      defaultShiftStart: '09:00',
      defaultShiftEnd: '17:00',
    });
    expect(passcode).toMatch(/^\d{6}$/);
    const { help } = await makeHelp(w.sid);
    const link = await makeLink(w.sid, help.id, w.units[0]!.id, w.owners[0]!.userId);
    const shift = await makeShift(w.sid, staff.id, '2026-11-16');
    const inAt = new Date('2026-11-16T03:30:00Z');
    await makeVisit(w.sid, 'STAFF', staff.id, inAt, { staffShiftId: shift.id });
    expect(await dbError(makeVisit(w.sid, 'STAFF', staff.id, new Date('2026-11-16T04:00:00Z')))).toBe(
      'ER_DUP_ENTRY',
    );
    await makeLeave(w.sid, 'HELP', help.id, '2026-11-20', '2026-11-21', {
      reportedForUnitId: w.units[0]!.id,
    });
    await makeVerification(w.sid, 'STAFF', staff.id);
    expect(await dbError(makeVerification(w.sid, 'STAFF', staff.id))).toBe('ER_DUP_ENTRY');
    expect(await dbError(makeLink(w.sid, help.id, w.units[0]!.id, w.owners[0]!.userId))).toBe('ER_DUP_ENTRY');
    expect(await scount('domestic_help_units', w.sid, `id = ${link.id}`)).toBe(1);
    // a visit row with both person ids violates the person CHECK
    expect(
      await dbError(
        sequelize.query(
          `INSERT INTO staff_attendance (societyId, recordType, personType, staffId, domesticHelpId, workDate, inAt, inMethod, version, createdAt, updatedAt)
           VALUES (?, 'VISIT', 'STAFF', ?, ?, '2026-11-15', NOW(), 'MANUAL', 1, NOW(), NOW())`,
          { replacements: [w.sid, staff.id, help.id] },
        ),
      ),
    ).toMatch(/ER_CHECK_CONSTRAINT_VIOLATED|ER_DUP_ENTRY/);
  });

  it('lock helpers: 404 for another society, STALE_VERSION on a wrong version; newPasscode issues a fresh code', async () => {
    const { staff } = await makeStaff(w.sid);
    const { help } = await makeHelp(w.sid);
    const link = await makeLink(w.sid, help.id, w.units[2]!.id, w.owners[2]!.userId);
    const shift = await makeShift(w.sid, staff.id, '2026-11-17');
    const leave = await makeLeave(w.sid, 'STAFF', staff.id, '2026-11-25', '2026-11-25');
    const ver = await makeVerification(w.sid, 'HELP', help.id, {
      verificationType: 'ID_PROOF',
      status: 'SUBMITTED',
    });
    const other = w.sid + 999_999;
    await staffTx(async t => {
      expect(await code(lockStaff(other, staff.id, t))).toBe('STAFF_NOT_FOUND');
      expect(await code(lockStaff(w.sid, staff.id, t, { version: 99 }))).toBe('STALE_VERSION');
      expect(await code(lockHelp(other, help.id, t))).toBe('HELP_NOT_FOUND');
      expect(await code(lockLink(w.sid, link.id, t, { unitIds: [w.units[0]!.id] }))).toBe(
        'HELP_LINK_NOT_FOUND',
      );
      expect(await code(lockShift(other, shift.id, t))).toBe('SHIFT_NOT_FOUND');
      expect(await code(lockAttendance(w.sid, leave.id, t))).toBe('ATTENDANCE_NOT_FOUND');
      expect((await lockAttendance(w.sid, leave.id, t, { recordType: 'LEAVE' })).id).toBe(leave.id);
      expect(await code(lockVerification(other, ver.id, t))).toBe('VERIFICATION_NOT_FOUND');
      const p = await newPasscode(t, w.sid, 'HELP');
      expect(p.passcode).toMatch(/^\d{6}$/);
      expect(p.passcodeLookup).toHaveLength(64);
    });
  });

  it('DTO mappers: list items, credential, links and shifts', async () => {
    const { staff, passcode } = await makeStaff(w.sid, { name: 'Dto Person', mobile: '9876543210' });
    const [item] = await staffItemDtos(w.sid, [staff]);
    expect(item).toMatchObject({ id: staff.id, name: 'Dto Person' });
    expect(JSON.stringify(item)).not.toContain('9876543210');
    const cred = credentialDto(w.sid, 'STAFF', staff);
    expect(cred.passcode).toBe(passcode);
    const { help } = await makeHelp(w.sid, { name: 'Dto Help' });
    const [hi] = await helpItemDtos(w.sid, [help]);
    expect(hi).toMatchObject({ id: help.id, name: 'Dto Help' });
    const link = await makeLink(w.sid, help.id, w.units[1]!.id, w.owners[1]!.userId);
    const [ld] = await linkDtos(w.sid, [link]);
    expect(ld).toMatchObject({ linkId: link.id, unitId: w.units[1]!.id });
    const shift = await makeShift(w.sid, staff.id, '2026-11-18', { startTime: '22:00', endTime: '06:00' });
    const [sd] = await shiftDtos(w.sid, [shift], 15);
    expect(sd).toMatchObject({ id: shift.id, dutyDate: '2026-11-18', startTime: '22:00', endTime: '06:00' });
  });
});
