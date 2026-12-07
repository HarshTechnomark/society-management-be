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
  AttendanceMark,
  AttendanceMode,
  AttendanceSource,
  AttendeeCapacity,
  ProxyStatus,
  Rsvp,
} from '../modules/governance/governance.constants';

/** Module 22 section 7.2: an invitee of a meeting (RSVP, attendance, proxy). The generated `quorumUnitKey` is not mapped. Versioned. */
export class MeetingAttendee extends Model<
  InferAttributes<MeetingAttendee>,
  InferCreationAttributes<MeetingAttendee>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare meetingId: number;
  declare userId: number;
  declare unitId: CreationOptional<number | null>;
  declare personName: string;
  declare capacity: AttendeeCapacity;
  declare hasVote: CreationOptional<boolean>;
  declare rsvp: CreationOptional<Rsvp>;
  declare rsvpAt: CreationOptional<Date | null>;
  declare attendance: CreationOptional<AttendanceMark>;
  declare attendanceMode: CreationOptional<AttendanceMode | null>;
  declare attendanceSource: CreationOptional<AttendanceSource | null>;
  declare checkedInAt: CreationOptional<Date | null>;
  declare countsForQuorum: CreationOptional<boolean>;
  declare proxyStatus: CreationOptional<ProxyStatus>;
  declare proxyHolderAttendeeId: CreationOptional<number | null>;
  declare proxyFileId: CreationOptional<number | null>;
  declare proxySubmittedAt: CreationOptional<Date | null>;
  declare proxyVerifiedAt: CreationOptional<Date | null>;
  declare proxyVerifiedBy: CreationOptional<number | null>;
  declare proxyRejectReason: CreationOptional<string | null>;
  declare reminderMask: CreationOptional<number>;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    MeetingAttendee.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        meetingId: fkColumn(false),
        userId: fkColumn(false),
        unitId: fkColumn(true),
        personName: { type: DataTypes.STRING(150), allowNull: false },
        capacity: { type: DataTypes.STRING(12), allowNull: false },
        hasVote: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
        rsvp: { type: DataTypes.STRING(8), allowNull: false, defaultValue: 'PENDING' },
        rsvpAt: dateColumn(),
        attendance: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'NOT_MARKED' },
        attendanceMode: { type: DataTypes.STRING(10), allowNull: true, defaultValue: null },
        attendanceSource: { type: DataTypes.STRING(12), allowNull: true, defaultValue: null },
        checkedInAt: dateColumn(),
        countsForQuorum: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        proxyStatus: { type: DataTypes.STRING(22), allowNull: false, defaultValue: 'NONE' },
        proxyHolderAttendeeId: fkColumn(true),
        proxyFileId: fkColumn(true),
        proxySubmittedAt: dateColumn(),
        proxyVerifiedAt: dateColumn(),
        proxyVerifiedBy: fkColumn(true),
        proxyRejectReason: { type: DataTypes.STRING(300), allowNull: true, defaultValue: null },
        reminderMask: { type: DataTypes.TINYINT.UNSIGNED, allowNull: false, defaultValue: 0 },
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'meeting_attendees' },
    );
  }
}
