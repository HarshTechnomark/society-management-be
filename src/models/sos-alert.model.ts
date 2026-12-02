import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { dateColumn, fkColumn, idColumn, timestampColumns } from './_columns';
import type { SosVia, SosCategory, SosStatus, ResponderStatus } from '../modules/gate/gate.constants';

/** Module 17 section 7.11: an SOS raised by a resident, a guard or an admin. `activeUnitKey` (generated) is not mapped. */
export class SosAlert extends Model<InferAttributes<SosAlert>, InferCreationAttributes<SosAlert>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare raisedByUserId: number;
  declare raisedVia: SosVia;
  declare unitId: number | null;
  declare locationNodeId: number | null;
  declare category: SosCategory;
  declare note: string | null;
  declare latitude: string | null;
  declare longitude: string | null;
  declare status: CreationOptional<SosStatus>;
  declare escalationLevel: CreationOptional<number>;
  declare lastEscalatedAt: Date | null;
  declare acknowledgedByUserId: number | null;
  declare acknowledgedAt: Date | null;
  declare responderStatus: ResponderStatus | null;
  declare responderUpdatedAt: Date | null;
  declare resolvedByUserId: number | null;
  declare resolvedAt: Date | null;
  declare resolutionNote: string | null;
  declare incidentId: number | null;
  declare clientEventId: string | null;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    SosAlert.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        raisedByUserId: fkColumn(false),
        raisedVia: { type: DataTypes.STRING(14), allowNull: false },
        unitId: fkColumn(true),
        locationNodeId: fkColumn(true),
        category: { type: DataTypes.STRING(10), allowNull: false },
        note: { type: DataTypes.STRING(300), allowNull: true, defaultValue: null },
        latitude: { type: DataTypes.DECIMAL(9, 6), allowNull: true, defaultValue: null },
        longitude: { type: DataTypes.DECIMAL(9, 6), allowNull: true, defaultValue: null },
        status: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'RAISED' },
        escalationLevel: { type: DataTypes.TINYINT.UNSIGNED, allowNull: false, defaultValue: 0 },
        lastEscalatedAt: dateColumn(),
        acknowledgedByUserId: fkColumn(true),
        acknowledgedAt: dateColumn(),
        responderStatus: { type: DataTypes.STRING(12), allowNull: true, defaultValue: null },
        responderUpdatedAt: dateColumn(),
        resolvedByUserId: fkColumn(true),
        resolvedAt: dateColumn(),
        resolutionNote: { type: DataTypes.STRING(1000), allowNull: true, defaultValue: null },
        incidentId: fkColumn(true),
        clientEventId: { type: DataTypes.CHAR(36), allowNull: true, defaultValue: null },
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'sos_alerts' },
    );
  }
}
