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
  AssetCategory,
  AssetStatus,
  DepreciationMethod,
  StatutoryType,
} from '../modules/vendors/vendors.constants';

/** One display-only spec pair of an asset (8.5.2). */
export interface AssetSpec {
  label: string;
  value: string;
}

/**
 * Module 21 section 7.6: a physical asset (lift, DG set, pump …). Paranoid, versioned. `qrToken` is case-sensitive and unique platform-wide
 * (BR-21-50). `complianceItemId` is module 23's item (no FK). DECIMAL columns are strings.
 */
export class Asset extends Model<InferAttributes<Asset>, InferCreationAttributes<Asset>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare category: AssetCategory;
  declare codeSeq: number;
  declare assetCode: string;
  declare name: string;
  declare description: CreationOptional<string | null>;
  declare locationNodeId: CreationOptional<number | null>;
  declare locationText: CreationOptional<string | null>;
  declare parentAssetId: CreationOptional<number | null>;
  declare make: CreationOptional<string | null>;
  declare model: CreationOptional<string | null>;
  declare serialNo: CreationOptional<string | null>;
  declare capacityText: CreationOptional<string | null>;
  declare specs: CreationOptional<AssetSpec[] | null>;
  declare installDate: CreationOptional<string | null>;
  declare purchaseDate: CreationOptional<string | null>;
  declare purchaseCostPaise: CreationOptional<number | null>;
  declare supplierVendorId: CreationOptional<number | null>;
  declare purchaseOrderId: CreationOptional<number | null>;
  declare warrantyUntil: CreationOptional<string | null>;
  declare warrantyNotifiedAt: CreationOptional<Date | null>;
  declare amcContractId: CreationOptional<number | null>;
  declare isCritical: CreationOptional<boolean>;
  declare status: CreationOptional<AssetStatus>;
  declare statusChangedAt: CreationOptional<Date | null>;
  declare breakdownSince: CreationOptional<Date | null>;
  declare totalDowntimeMinutes: CreationOptional<number>;
  declare costToDatePaise: CreationOptional<number>;
  declare depreciationMethod: CreationOptional<DepreciationMethod>;
  declare usefulLifeYears: CreationOptional<number | null>;
  declare salvageValuePaise: CreationOptional<number | null>;
  declare wdvRatePct: CreationOptional<string | null>;
  declare qrToken: string;
  declare statutoryType: CreationOptional<StatutoryType>;
  declare statutoryCertificateNo: CreationOptional<string | null>;
  declare statutoryAuthority: CreationOptional<string | null>;
  declare statutoryValidUntil: CreationOptional<string | null>;
  declare complianceItemId: CreationOptional<number | null>;
  declare retiredAt: CreationOptional<Date | null>;
  declare retireReason: CreationOptional<string | null>;
  declare disposalValuePaise: CreationOptional<number | null>;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
  declare deletedAt: CreationOptional<Date | null>;

  static initModel(sequelize: Sequelize): void {
    const str = (n: number) => ({ type: DataTypes.STRING(n), allowNull: true, defaultValue: null });
    const date = () => ({ type: DataTypes.DATEONLY, allowNull: true, defaultValue: null });
    const money = () => ({ type: DataTypes.BIGINT, allowNull: true, defaultValue: null });
    Asset.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        category: { type: DataTypes.STRING(20), allowNull: false },
        codeSeq: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
        assetCode: { type: DataTypes.STRING(16), allowNull: false },
        name: { type: DataTypes.STRING(120), allowNull: false },
        description: str(1000),
        locationNodeId: fkColumn(true),
        locationText: str(200),
        parentAssetId: fkColumn(true),
        make: str(80),
        model: str(80),
        serialNo: str(80),
        capacityText: str(80),
        specs: { type: DataTypes.JSON, allowNull: true, defaultValue: null },
        installDate: date(),
        purchaseDate: date(),
        purchaseCostPaise: money(),
        supplierVendorId: fkColumn(true),
        purchaseOrderId: fkColumn(true),
        warrantyUntil: date(),
        warrantyNotifiedAt: dateColumn(),
        amcContractId: fkColumn(true),
        isCritical: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'ACTIVE' },
        statusChangedAt: dateColumn(),
        breakdownSince: dateColumn(),
        totalDowntimeMinutes: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
        costToDatePaise: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
        depreciationMethod: { type: DataTypes.STRING(4), allowNull: false, defaultValue: 'NONE' },
        usefulLifeYears: { type: DataTypes.TINYINT.UNSIGNED, allowNull: true, defaultValue: null },
        salvageValuePaise: money(),
        wdvRatePct: { type: DataTypes.DECIMAL(9, 4), allowNull: true, defaultValue: null },
        qrToken: { type: DataTypes.CHAR(16), allowNull: false },
        statutoryType: { type: DataTypes.STRING(24), allowNull: false, defaultValue: 'NONE' },
        statutoryCertificateNo: str(80),
        statutoryAuthority: str(160),
        statutoryValidUntil: date(),
        complianceItemId: fkColumn(true),
        retiredAt: dateColumn(),
        retireReason: str(500),
        disposalValuePaise: money(),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
        deletedAt: dateColumn(),
      },
      { sequelize, tableName: 'assets', paranoid: true },
    );
  }
}
