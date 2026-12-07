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
  LinkedEntityType,
  ResolutionKind,
  ResolutionStatus,
} from '../modules/governance/governance.constants';

/** Module 22 section 7.4: a numbered resolution of a meeting. Never deleted by a person; locked when the minutes are approved. Versioned. */
export class Resolution extends Model<InferAttributes<Resolution>, InferCreationAttributes<Resolution>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare meetingId: number;
  declare agendaItemId: CreationOptional<number | null>;
  declare resolutionNo: string;
  declare resolutionKind: ResolutionKind;
  declare text: string;
  declare proposerAttendeeId: CreationOptional<number | null>;
  declare seconderAttendeeId: CreationOptional<number | null>;
  declare voteSource: CreationOptional<'MANUAL' | 'POLL'>;
  declare pollId: CreationOptional<number | null>;
  declare votesFor: CreationOptional<number>;
  declare votesAgainst: CreationOptional<number>;
  declare votesAbstain: CreationOptional<number>;
  declare votingPresent: CreationOptional<number>;
  declare castingVote: CreationOptional<'FOR' | 'AGAINST' | null>;
  declare status: ResolutionStatus;
  declare withdrawReason: CreationOptional<string | null>;
  declare decidedAt: Date;
  declare linkedEntityType: CreationOptional<LinkedEntityType | null>;
  declare linkedEntityId: CreationOptional<number | null>;
  declare amountPaise: CreationOptional<number | null>;
  declare isLocked: CreationOptional<boolean>;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    const count = () => ({ type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 });
    Resolution.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        meetingId: fkColumn(false),
        agendaItemId: fkColumn(true),
        resolutionNo: { type: DataTypes.STRING(30), allowNull: false },
        resolutionKind: { type: DataTypes.STRING(8), allowNull: false },
        text: { type: DataTypes.STRING(4000), allowNull: false },
        proposerAttendeeId: fkColumn(true),
        seconderAttendeeId: fkColumn(true),
        voteSource: { type: DataTypes.STRING(6), allowNull: false, defaultValue: 'MANUAL' },
        pollId: fkColumn(true),
        votesFor: count(),
        votesAgainst: count(),
        votesAbstain: count(),
        votingPresent: count(),
        castingVote: { type: DataTypes.STRING(7), allowNull: true, defaultValue: null },
        status: { type: DataTypes.STRING(10), allowNull: false },
        withdrawReason: { type: DataTypes.STRING(300), allowNull: true, defaultValue: null },
        decidedAt: dateColumn(false),
        linkedEntityType: { type: DataTypes.STRING(20), allowNull: true, defaultValue: null },
        linkedEntityId: fkColumn(true),
        amountPaise: { type: DataTypes.BIGINT, allowNull: true, defaultValue: null },
        isLocked: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'resolutions' },
    );
  }
}
