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
  ActionStatus,
  AgendaItemKind,
  AgendaOutcome,
  ResolutionKind,
} from '../modules/governance/governance.constants';

/** Module 22 section 7.3: an agenda item (`kind = 'AGENDA'`) or an action item (`'ACTION'`). Paranoid, versioned; `activeSeqKey` not mapped. */
export class AgendaItem extends Model<InferAttributes<AgendaItem>, InferCreationAttributes<AgendaItem>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare meetingId: number;
  declare kind: AgendaItemKind;
  declare seq: number;
  declare title: string;
  declare description: CreationOptional<string | null>;
  declare presenterUserId: CreationOptional<number | null>;
  declare notes: CreationOptional<string | null>;
  declare outcome: CreationOptional<AgendaOutcome>;
  declare requiresResolution: CreationOptional<boolean>;
  declare resolutionKind: CreationOptional<ResolutionKind | null>;
  declare draftResolutionText: CreationOptional<string | null>;
  declare addedAfterPublish: CreationOptional<boolean>;
  declare attachmentFileIds: CreationOptional<number[] | null>;
  declare durationMinutes: CreationOptional<number | null>;
  declare parentItemId: CreationOptional<number | null>;
  declare ownerUserId: CreationOptional<number | null>;
  declare dueDate: CreationOptional<string | null>;
  declare actionStatus: CreationOptional<ActionStatus | null>;
  declare completedAt: CreationOptional<Date | null>;
  declare completionNote: CreationOptional<string | null>;
  declare cancelReason: CreationOptional<string | null>;
  declare lastReminderOn: CreationOptional<string | null>;
  declare lastOverdueNoticeOn: CreationOptional<string | null>;
  declare escalatedAt: CreationOptional<Date | null>;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
  declare deletedAt: CreationOptional<Date | null>;

  static initModel(sequelize: Sequelize): void {
    const opt = (n: number) => ({ type: DataTypes.STRING(n), allowNull: true, defaultValue: null });
    const day = () => ({ type: DataTypes.DATEONLY, allowNull: true, defaultValue: null });
    AgendaItem.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        meetingId: fkColumn(false),
        kind: { type: DataTypes.STRING(6), allowNull: false },
        seq: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: false },
        title: { type: DataTypes.STRING(250), allowNull: false },
        description: opt(5000),
        presenterUserId: fkColumn(true),
        notes: opt(5000),
        outcome: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'PENDING' },
        requiresResolution: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        resolutionKind: opt(8),
        draftResolutionText: opt(2000),
        addedAfterPublish: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        attachmentFileIds: { type: DataTypes.JSON, allowNull: true, defaultValue: null },
        durationMinutes: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: true, defaultValue: null },
        parentItemId: fkColumn(true),
        ownerUserId: fkColumn(true),
        dueDate: day(),
        actionStatus: opt(12),
        completedAt: dateColumn(),
        completionNote: opt(500),
        cancelReason: opt(300),
        lastReminderOn: day(),
        lastOverdueNoticeOn: day(),
        escalatedAt: dateColumn(),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
        deletedAt: dateColumn(),
      },
      { sequelize, tableName: 'agenda_items', paranoid: true },
    );
  }
}
