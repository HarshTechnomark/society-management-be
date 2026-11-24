import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { dateColumn, fkColumn, idColumn, timestampColumns } from './_columns';
import type { CheckpointStatus } from '../modules/gate/gate.constants';

/** Module 17 section 7.7: a QR / NFC checkpoint at a module 08 location node. `activeNameKey` and `activeNfcKey` (generated) are not mapped. */
export class PatrolCheckpoint extends Model<
  InferAttributes<PatrolCheckpoint>,
  InferCreationAttributes<PatrolCheckpoint>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare locationNodeId: number;
  declare name: string;
  declare scanToken: string;
  declare nfcUid: string | null;
  declare latitude: string | null;
  declare longitude: string | null;
  declare radiusMeters: CreationOptional<number>;
  declare instructions: string | null;
  declare sortOrder: CreationOptional<number>;
  declare status: CreationOptional<CheckpointStatus>;
  declare archivedAt: Date | null;
  declare tokenRotatedAt: Date | null;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    PatrolCheckpoint.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        locationNodeId: fkColumn(false),
        name: { type: DataTypes.STRING(80), allowNull: false },
        scanToken: { type: DataTypes.CHAR(16), allowNull: false },
        nfcUid: { type: DataTypes.STRING(32), allowNull: true, defaultValue: null },
        latitude: { type: DataTypes.DECIMAL(9, 6), allowNull: true, defaultValue: null },
        longitude: { type: DataTypes.DECIMAL(9, 6), allowNull: true, defaultValue: null },
        radiusMeters: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: false, defaultValue: 50 },
        instructions: { type: DataTypes.STRING(300), allowNull: true, defaultValue: null },
        sortOrder: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: false, defaultValue: 0 },
        status: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'ACTIVE' },
        archivedAt: dateColumn(),
        tokenRotatedAt: dateColumn(),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'patrol_checkpoints' },
    );
  }
}
