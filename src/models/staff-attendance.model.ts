import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { dateColumn, fkColumn, idColumn, timestampColumns } from './_columns';
import type {
  LeaveStatus,
  LeaveType,
  OutMethod,
  PersonType,
  RecordType,
  RequestedVia,
  VisitMethod,
} from '../modules/staff/staff.constants';

/**
 * Module 20 section 7.5: a VISIT (entry to exit) of a staff member or help, or a LEAVE row (staff leave, help absence). Not paranoid: visits
 * are voided, leave is cancelled. `leaveDays` (DECIMAL 4,1) comes back as a string (`'1.0'`). The generated `openStaffKey` / `openHelpKey`
 * (BR-20-25) are not mapped.
 */
export class StaffAttendance extends Model<
  InferAttributes<StaffAttendance>,
  InferCreationAttributes<StaffAttendance>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare recordType: RecordType;
  declare personType: PersonType;
  declare staffId: CreationOptional<number | null>;
  declare domesticHelpId: CreationOptional<number | null>;
  declare workDate: CreationOptional<string | null>;
  declare inAt: CreationOptional<Date | null>;
  declare outAt: CreationOptional<Date | null>;
  declare inMethod: CreationOptional<VisitMethod | null>;
  declare outMethod: CreationOptional<OutMethod | null>;
  declare inRecordedBy: CreationOptional<number | null>;
  declare outRecordedBy: CreationOptional<number | null>;
  declare inLocationNodeId: CreationOptional<number | null>;
  declare outLocationNodeId: CreationOptional<number | null>;
  declare inClientEventId: CreationOptional<string | null>;
  declare outClientEventId: CreationOptional<string | null>;
  declare isOfflineCapture: CreationOptional<boolean>;
  declare staffShiftId: CreationOptional<number | null>;
  declare lateMinutes: CreationOptional<number | null>;
  declare missingExit: CreationOptional<boolean>;
  declare overrideReason: CreationOptional<string | null>;
  declare correctionReason: CreationOptional<string | null>;
  declare voidedAt: CreationOptional<Date | null>;
  declare voidedBy: CreationOptional<number | null>;
  declare voidReason: CreationOptional<string | null>;
  declare leaveType: CreationOptional<LeaveType | null>;
  declare leaveFrom: CreationOptional<string | null>;
  declare leaveTo: CreationOptional<string | null>;
  declare isHalfDay: CreationOptional<boolean>;
  declare leaveDays: CreationOptional<string | null>;
  declare leaveStatus: CreationOptional<LeaveStatus | null>;
  declare leaveReason: CreationOptional<string | null>;
  declare requestedBy: CreationOptional<number | null>;
  declare requestedVia: CreationOptional<RequestedVia | null>;
  declare reportedForUnitId: CreationOptional<number | null>;
  declare decidedBy: CreationOptional<number | null>;
  declare decidedAt: CreationOptional<Date | null>;
  declare decisionNote: CreationOptional<string | null>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare version: CreationOptional<number>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    const str = (n: number) => ({ type: DataTypes.STRING(n), allowNull: true, defaultValue: null });
    const date = () => ({ type: DataTypes.DATEONLY, allowNull: true, defaultValue: null });
    const flag = () => ({ type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false });
    const uuid = () => ({ type: DataTypes.CHAR(36), allowNull: true, defaultValue: null });
    StaffAttendance.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        recordType: { type: DataTypes.STRING(6), allowNull: false },
        personType: { type: DataTypes.STRING(6), allowNull: false },
        staffId: fkColumn(true),
        domesticHelpId: fkColumn(true),
        workDate: date(),
        inAt: dateColumn(),
        outAt: dateColumn(),
        inMethod: str(14),
        outMethod: str(14),
        inRecordedBy: fkColumn(true),
        outRecordedBy: fkColumn(true),
        inLocationNodeId: fkColumn(true),
        outLocationNodeId: fkColumn(true),
        inClientEventId: uuid(),
        outClientEventId: uuid(),
        isOfflineCapture: flag(),
        staffShiftId: fkColumn(true),
        lateMinutes: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: true, defaultValue: null },
        missingExit: flag(),
        overrideReason: str(200),
        correctionReason: str(200),
        voidedAt: dateColumn(),
        voidedBy: fkColumn(true),
        voidReason: str(200),
        leaveType: str(14),
        leaveFrom: date(),
        leaveTo: date(),
        isHalfDay: flag(),
        leaveDays: { type: DataTypes.DECIMAL(4, 1), allowNull: true, defaultValue: null },
        leaveStatus: str(10),
        leaveReason: str(300),
        requestedBy: fkColumn(true),
        requestedVia: str(10),
        reportedForUnitId: fkColumn(true),
        decidedBy: fkColumn(true),
        decidedAt: dateColumn(),
        decisionNote: str(300),
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        ...timestampColumns,
      },
      { sequelize, tableName: 'staff_attendance' },
    );
  }
}
