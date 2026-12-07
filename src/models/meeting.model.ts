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
  CountBasis,
  InviteeScope,
  MeetingMode,
  MeetingStatus,
  MeetingType,
  MinutesStatus,
} from '../modules/governance/governance.constants';

/** Module 22 section 7.1: a committee, sub-committee, AGM or SGM meeting with its notice, quorum and minutes. Paranoid (drafts), versioned. */
export class Meeting extends Model<InferAttributes<Meeting>, InferCreationAttributes<Meeting>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare meetingNo: CreationOptional<string | null>;
  declare meetingType: MeetingType;
  declare title: string;
  declare description: CreationOptional<string | null>;
  declare mode: CreationOptional<MeetingMode>;
  declare venue: CreationOptional<string | null>;
  declare onlineLink: CreationOptional<string | null>;
  declare scheduledStartAt: Date;
  declare scheduledEndAt: CreationOptional<Date | null>;
  declare status: CreationOptional<MeetingStatus>;
  declare inviteeScope: InviteeScope;
  declare countBasis: CountBasis;
  declare parentMeetingId: CreationOptional<number | null>;
  declare agendaTemplate: CreationOptional<'NONE' | 'AGM_STANDARD'>;
  declare agendaRevision: CreationOptional<number>;
  declare financialYear: string;
  declare quorumRule: CreationOptional<Record<string, unknown> | null>;
  declare noticeDaysRequired: CreationOptional<number | null>;
  declare shortNoticeReason: CreationOptional<string | null>;
  declare noticePublishedAt: CreationOptional<Date | null>;
  declare noticeId: CreationOptional<number | null>;
  declare noticeDocumentId: CreationOptional<number | null>;
  declare startedAt: CreationOptional<Date | null>;
  declare closedAt: CreationOptional<Date | null>;
  declare adjournedAt: CreationOptional<Date | null>;
  declare cancelledAt: CreationOptional<Date | null>;
  declare adjournReason: CreationOptional<string | null>;
  declare cancelReason: CreationOptional<string | null>;
  declare eligibleCount: CreationOptional<number | null>;
  declare quorumRequired: CreationOptional<number | null>;
  declare quorumReachedAt: CreationOptional<Date | null>;
  declare minutesStatus: CreationOptional<MinutesStatus>;
  declare minutesText: CreationOptional<string | null>;
  declare minutesApprovalRequestId: CreationOptional<number | null>;
  declare minutesReturnComment: CreationOptional<string | null>;
  declare minutesApprovedAt: CreationOptional<Date | null>;
  declare minutesApprovedBy: CreationOptional<number | null>;
  declare minutesContentHash: CreationOptional<string | null>;
  declare minutesErrata: CreationOptional<{ at: string; by: number | null; text: string }[] | null>;
  declare minutesDocumentId: CreationOptional<number | null>;
  declare minutesDueBy: CreationOptional<string | null>;
  declare lastMinutesReminderDay: CreationOptional<number | null>;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
  declare deletedAt: CreationOptional<Date | null>;

  static initModel(sequelize: Sequelize): void {
    const str = (n: number, def: string | null = null, allowNull = true) => ({
      type: DataTypes.STRING(n),
      allowNull,
      ...(def !== null || allowNull ? { defaultValue: def } : {}),
    });
    Meeting.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        meetingNo: str(30),
        meetingType: { type: DataTypes.STRING(14), allowNull: false },
        title: { type: DataTypes.STRING(200), allowNull: false },
        description: str(2000),
        mode: str(10, 'IN_PERSON', false),
        venue: str(200),
        onlineLink: str(500),
        scheduledStartAt: dateColumn(false),
        scheduledEndAt: dateColumn(),
        status: str(12, 'DRAFT', false),
        inviteeScope: { type: DataTypes.STRING(12), allowNull: false },
        countBasis: { type: DataTypes.STRING(6), allowNull: false },
        parentMeetingId: fkColumn(true),
        agendaTemplate: str(12, 'NONE', false),
        agendaRevision: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
        financialYear: { type: DataTypes.CHAR(7), allowNull: false },
        quorumRule: { type: DataTypes.JSON, allowNull: true, defaultValue: null },
        noticeDaysRequired: { type: DataTypes.TINYINT.UNSIGNED, allowNull: true, defaultValue: null },
        shortNoticeReason: str(300),
        noticePublishedAt: dateColumn(),
        noticeId: fkColumn(true),
        noticeDocumentId: fkColumn(true),
        startedAt: dateColumn(),
        closedAt: dateColumn(),
        adjournedAt: dateColumn(),
        cancelledAt: dateColumn(),
        adjournReason: str(300),
        cancelReason: str(300),
        eligibleCount: { type: DataTypes.INTEGER.UNSIGNED, allowNull: true, defaultValue: null },
        quorumRequired: { type: DataTypes.INTEGER.UNSIGNED, allowNull: true, defaultValue: null },
        quorumReachedAt: dateColumn(),
        minutesStatus: str(12, 'NOT_STARTED', false),
        minutesText: { type: DataTypes.TEXT('medium'), allowNull: true, defaultValue: null },
        minutesApprovalRequestId: fkColumn(true),
        minutesReturnComment: str(1000),
        minutesApprovedAt: dateColumn(),
        minutesApprovedBy: fkColumn(true),
        minutesContentHash: { type: DataTypes.CHAR(64), allowNull: true, defaultValue: null },
        minutesErrata: { type: DataTypes.JSON, allowNull: true, defaultValue: null },
        minutesDocumentId: fkColumn(true),
        minutesDueBy: { type: DataTypes.DATEONLY, allowNull: true, defaultValue: null },
        lastMinutesReminderDay: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: true, defaultValue: null },
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
        deletedAt: dateColumn(),
      },
      { sequelize, tableName: 'meetings', paranoid: true },
    );
  }
}
