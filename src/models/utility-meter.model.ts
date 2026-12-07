import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { dateColumn, fkColumn, idColumn, timestampColumns } from './_columns';
import type { MeterScope, MeterStatus, MeterType, MeterUom } from '../modules/vendors/vendors.constants';

/**
 * Module 21 section 7.9: a utility meter (society main, common, flat, asset). Versioned, not paranoid (REMOVED). Values are milli-units
 * (1/1000 of `uom`); `multiplier` is a string (`'1.0000'`). The generated `billableKey` is not mapped.
 */
export class UtilityMeter extends Model<
  InferAttributes<UtilityMeter>,
  InferCreationAttributes<UtilityMeter>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare meterCode: string;
  declare meterType: MeterType;
  declare scope: MeterScope;
  declare unitId: CreationOptional<number | null>;
  declare assetId: CreationOptional<number | null>;
  declare locationNodeId: CreationOptional<number | null>;
  declare uom: MeterUom;
  declare multiplier: CreationOptional<string>;
  declare isBillable: CreationOptional<boolean>;
  declare serialNo: CreationOptional<string | null>;
  declare installedOn: CreationOptional<string | null>;
  declare initialReadingMilli: CreationOptional<number>;
  declare lastReadingMilli: CreationOptional<number | null>;
  declare lastReadingDate: CreationOptional<string | null>;
  declare status: CreationOptional<MeterStatus>;
  declare statusChangedAt: CreationOptional<Date | null>;
  declare replacedByMeterId: CreationOptional<number | null>;
  declare notes: CreationOptional<string | null>;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    UtilityMeter.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        meterCode: { type: DataTypes.STRING(30), allowNull: false },
        meterType: { type: DataTypes.STRING(18), allowNull: false },
        scope: { type: DataTypes.STRING(14), allowNull: false },
        unitId: fkColumn(true),
        assetId: fkColumn(true),
        locationNodeId: fkColumn(true),
        uom: { type: DataTypes.STRING(6), allowNull: false },
        multiplier: { type: DataTypes.DECIMAL(10, 4), allowNull: false, defaultValue: '1.0000' },
        isBillable: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        serialNo: { type: DataTypes.STRING(60), allowNull: true, defaultValue: null },
        installedOn: { type: DataTypes.DATEONLY, allowNull: true, defaultValue: null },
        initialReadingMilli: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
        lastReadingMilli: { type: DataTypes.BIGINT, allowNull: true, defaultValue: null },
        lastReadingDate: { type: DataTypes.DATEONLY, allowNull: true, defaultValue: null },
        status: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'ACTIVE' },
        statusChangedAt: dateColumn(),
        replacedByMeterId: fkColumn(true),
        notes: { type: DataTypes.STRING(500), allowNull: true, defaultValue: null },
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'utility_meters' },
    );
  }
}
