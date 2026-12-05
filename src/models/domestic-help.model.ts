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
  AddedVia,
  Gender,
  HelpStatus,
  HelpType,
  VerificationStatus,
} from '../modules/staff/staff.constants';

/**
 * Module 20 section 7.3: a domestic help shared by the flats that engage her (`domestic_help_units`). Paranoid (`deletedAt`). `ratingAvgX100`
 * is the average × 100 (BR-20-52). The generated keys (`mobileActiveKey`, `passcodeActiveKey`) are not mapped.
 */
export class DomesticHelp extends Model<
  InferAttributes<DomesticHelp>,
  InferCreationAttributes<DomesticHelp>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare name: string;
  declare mobile: CreationOptional<string | null>;
  declare gender: CreationOptional<Gender | null>;
  declare helpType: HelpType;
  declare photoFileId: CreationOptional<number | null>;
  declare status: HelpStatus;
  declare statusReason: CreationOptional<string | null>;
  declare addedVia: AddedVia;
  declare verificationStatus: CreationOptional<VerificationStatus>;
  declare passcodeLookup: string;
  declare passcodeEnc: Buffer;
  declare qrVersion: CreationOptional<number>;
  declare blacklistEntryId: CreationOptional<number | null>;
  declare ratingAvgX100: CreationOptional<number | null>;
  declare ratingCount: CreationOptional<number>;
  declare emergencyContactName: CreationOptional<string | null>;
  declare emergencyContactMobile: CreationOptional<string | null>;
  declare address: CreationOptional<string | null>;
  declare approvedBy: CreationOptional<number | null>;
  declare approvedAt: CreationOptional<Date | null>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare version: CreationOptional<number>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
  declare deletedAt: CreationOptional<Date | null>;

  static initModel(sequelize: Sequelize): void {
    const str = (n: number) => ({ type: DataTypes.STRING(n), allowNull: true, defaultValue: null });
    DomesticHelp.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        name: { type: DataTypes.STRING(120), allowNull: false },
        mobile: { type: DataTypes.CHAR(10), allowNull: true, defaultValue: null },
        gender: str(12),
        helpType: { type: DataTypes.STRING(20), allowNull: false },
        photoFileId: fkColumn(true),
        status: { type: DataTypes.STRING(18), allowNull: false },
        statusReason: str(300),
        addedVia: { type: DataTypes.STRING(10), allowNull: false },
        verificationStatus: { type: DataTypes.STRING(14), allowNull: false, defaultValue: 'NOT_SUBMITTED' },
        passcodeLookup: { type: DataTypes.CHAR(64), allowNull: false },
        passcodeEnc: { type: DataTypes.BLOB, allowNull: false },
        qrVersion: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: false, defaultValue: 1 },
        blacklistEntryId: fkColumn(true),
        ratingAvgX100: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: true, defaultValue: null },
        ratingCount: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
        emergencyContactName: str(120),
        emergencyContactMobile: { type: DataTypes.CHAR(10), allowNull: true, defaultValue: null },
        address: str(300),
        approvedBy: fkColumn(true),
        approvedAt: dateColumn(),
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        ...timestampColumns,
        deletedAt: dateColumn(),
      },
      { sequelize, tableName: 'domestic_helps', paranoid: true },
    );
  }
}
