import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { dateColumn, fkColumn, idColumn, timestampColumns } from './_columns';
import type { ShiftStatus, ShiftEndReason } from '../modules/gate/gate.constants';
import type { HandoverSnapshot } from '../modules/gate/gate.types';

/** Module 17 section 7.6: a rostered or unrostered guard shift. `onDutyKey` (generated) is not mapped. */
export class GuardShift extends Model<InferAttributes<GuardShift>, InferCreationAttributes<GuardShift>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare guardUserId: number;
  declare gateNodeId: number | null;
  declare plannedStart: Date | null;
  declare plannedEnd: Date | null;
  declare status: CreationOptional<ShiftStatus>;
  declare startedAt: Date | null;
  declare startDeviceId: number | null;
  declare sessionId: number | null;
  declare endedAt: Date | null;
  declare endReason: ShiftEndReason | null;
  declare handoverNote: string | null;
  declare handoverChecklist: Record<string, boolean> | null;
  declare handoverSnapshot: HandoverSnapshot | null;
  declare handoverToUserId: number | null;
  declare handoverAcknowledgedAt: Date | null;
  declare handoverAcknowledgedBy: number | null;
  declare cancelReason: string | null;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    GuardShift.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        guardUserId: fkColumn(false),
        gateNodeId: fkColumn(true),
        plannedStart: dateColumn(),
        plannedEnd: dateColumn(),
        status: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'SCHEDULED' },
        startedAt: dateColumn(),
        startDeviceId: fkColumn(true),
        sessionId: fkColumn(true),
        endedAt: dateColumn(),
        endReason: { type: DataTypes.STRING(10), allowNull: true, defaultValue: null },
        handoverNote: { type: DataTypes.STRING(1000), allowNull: true, defaultValue: null },
        handoverChecklist: { type: DataTypes.JSON, allowNull: true, defaultValue: null },
        handoverSnapshot: { type: DataTypes.JSON, allowNull: true, defaultValue: null },
        handoverToUserId: fkColumn(true),
        handoverAcknowledgedAt: dateColumn(),
        handoverAcknowledgedBy: fkColumn(true),
        cancelReason: { type: DataTypes.STRING(200), allowNull: true, defaultValue: null },
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'guard_shifts' },
    );
  }
}
