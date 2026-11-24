import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { dateColumn, fkColumn, idColumn, timestampColumns } from './_columns';
import type { RoundStatus } from '../modules/gate/gate.constants';

/** Module 17 section 7.8: a scheduled or ad-hoc patrol round with its checkpoint snapshot. */
export class PatrolRound extends Model<InferAttributes<PatrolRound>, InferCreationAttributes<PatrolRound>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare planKey: string;
  declare planName: string;
  declare scheduledStart: Date;
  declare windowEnd: Date;
  declare ordered: CreationOptional<boolean>;
  declare checkpointIds: number[];
  declare expectedCount: number;
  declare scannedCount: CreationOptional<number>;
  declare validScanCount: CreationOptional<number>;
  declare status: CreationOptional<RoundStatus>;
  declare startedAt: Date | null;
  declare startedByUserId: number | null;
  declare completedAt: Date | null;
  declare closedAt: Date | null;
  declare missedCheckpointIds: number[] | null;
  declare missedAlertSentAt: Date | null;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    PatrolRound.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        planKey: { type: DataTypes.STRING(30), allowNull: false },
        planName: { type: DataTypes.STRING(60), allowNull: false },
        scheduledStart: dateColumn(false),
        windowEnd: dateColumn(false),
        ordered: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        checkpointIds: { type: DataTypes.JSON, allowNull: false },
        expectedCount: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: false },
        scannedCount: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: false, defaultValue: 0 },
        validScanCount: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: false, defaultValue: 0 },
        status: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'SCHEDULED' },
        startedAt: dateColumn(),
        startedByUserId: fkColumn(true),
        completedAt: dateColumn(),
        closedAt: dateColumn(),
        missedCheckpointIds: { type: DataTypes.JSON, allowNull: true, defaultValue: null },
        missedAlertSentAt: dateColumn(),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'patrol_rounds' },
    );
  }
}
