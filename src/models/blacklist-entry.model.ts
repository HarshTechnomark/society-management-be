import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { dateColumn, fkColumn, idColumn, timestampColumns } from './_columns';
import type { BlacklistAction, BlacklistSubject, BlacklistStatus } from '../modules/gate/gate.constants';

/**
 * Module 17 section 7.12: a BLOCK or WATCH entry by mobile hash, vehicle number or name. The plain mobile is never stored; `mobileEnc` (module 27
 * fix, BR-27-48) is the mobile encrypted with `encryptCode`, read only by the gate bootstrap for `mobileHashOffline`. `activeMobileKey` and
 * `activeVehicleKey` (generated) are not mapped.
 */
export class BlacklistEntry extends Model<
  InferAttributes<BlacklistEntry>,
  InferCreationAttributes<BlacklistEntry>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare personName: string | null;
  declare mobileHash: string | null;
  declare mobileLast4: string | null;
  declare mobileEnc: CreationOptional<string | null>;
  declare vehicleNumber: string | null;
  declare action: BlacklistAction;
  declare reason: string;
  declare photoFileId: number | null;
  declare subjectType: CreationOptional<BlacklistSubject>;
  declare subjectId: number | null;
  declare status: CreationOptional<BlacklistStatus>;
  declare expiresAt: Date | null;
  declare removedAt: Date | null;
  declare removedBy: number | null;
  declare removeReason: string | null;
  declare hitCount: CreationOptional<number>;
  declare lastHitAt: Date | null;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    BlacklistEntry.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        personName: { type: DataTypes.STRING(120), allowNull: true, defaultValue: null },
        mobileHash: { type: DataTypes.CHAR(64), allowNull: true, defaultValue: null },
        mobileLast4: { type: DataTypes.CHAR(4), allowNull: true, defaultValue: null },
        mobileEnc: { type: DataTypes.STRING(120), allowNull: true, defaultValue: null },
        vehicleNumber: { type: DataTypes.STRING(12), allowNull: true, defaultValue: null },
        action: { type: DataTypes.STRING(6), allowNull: false },
        reason: { type: DataTypes.STRING(300), allowNull: false },
        photoFileId: fkColumn(true),
        subjectType: { type: DataTypes.STRING(8), allowNull: false, defaultValue: 'VISITOR' },
        subjectId: fkColumn(true),
        status: { type: DataTypes.STRING(8), allowNull: false, defaultValue: 'ACTIVE' },
        expiresAt: dateColumn(),
        removedAt: dateColumn(),
        removedBy: fkColumn(true),
        removeReason: { type: DataTypes.STRING(300), allowNull: true, defaultValue: null },
        hitCount: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
        lastHitAt: dateColumn(),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'blacklist_entries' },
    );
  }
}
