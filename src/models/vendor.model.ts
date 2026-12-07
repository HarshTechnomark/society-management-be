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
  BankStatus,
  EntityType,
  GstRegistrationType,
  KycDocType,
  PortalStatus,
  TdsSection,
  VendorCategory,
  VendorStatus,
} from '../modules/vendors/vendors.constants';

/** One KYC document of a vendor (BR-21-11). `validUntil` is `YYYY-MM-DD` or null. */
export interface KycDocument {
  docType: KycDocType;
  fileId: number;
  validUntil: string | null;
}

/**
 * Module 21 section 7.1: a vendor of the society. Paranoid (`deletedAt`); `version` is bumped by the services. DATE columns are `YYYY-MM-DD`
 * strings, DECIMAL columns strings (`'2.0000'`). The default scope leaves out the two encrypted account numbers; scope `withBankSecret` adds
 * them (reveal and verify only). The generated `gstinKey` is not mapped.
 */
export class Vendor extends Model<InferAttributes<Vendor>, InferCreationAttributes<Vendor>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare codeSeq: number;
  declare vendorCode: string;
  declare legalName: string;
  declare tradeName: CreationOptional<string | null>;
  declare entityType: EntityType;
  declare primaryCategory: VendorCategory;
  declare otherCategories: CreationOptional<VendorCategory[] | null>;
  declare gstRegistrationType: CreationOptional<GstRegistrationType>;
  declare gstin: CreationOptional<string | null>;
  declare pan: CreationOptional<string | null>;
  declare msmeUdyamNo: CreationOptional<string | null>;
  declare contactName: string;
  declare mobile: string;
  declare altMobile: CreationOptional<string | null>;
  declare email: CreationOptional<string | null>;
  declare addressLine1: CreationOptional<string | null>;
  declare addressLine2: CreationOptional<string | null>;
  declare city: CreationOptional<string | null>;
  declare stateCode: string;
  declare pincode: CreationOptional<string | null>;
  declare defaultTdsSection: CreationOptional<TdsSection>;
  declare defaultTdsRatePct: CreationOptional<string | null>;
  declare paymentTermsDays: CreationOptional<number>;
  declare status: CreationOptional<VendorStatus>;
  declare statusReason: CreationOptional<string | null>;
  declare statusChangedAt: CreationOptional<Date | null>;
  declare blacklistedUntil: CreationOptional<string | null>;
  declare kycDocuments: CreationOptional<KycDocument[]>;
  declare kycNextExpiryOn: CreationOptional<string | null>;
  declare kycHasExpired: CreationOptional<boolean>;
  declare ratingAvg: CreationOptional<string | null>;
  declare ratingCount: CreationOptional<number>;
  declare bankStatus: CreationOptional<BankStatus>;
  declare bankAccountHolder: CreationOptional<string | null>;
  declare bankIfsc: CreationOptional<string | null>;
  declare bankAccountNumberEnc: CreationOptional<Buffer | null>;
  declare bankAccountLast4: CreationOptional<string | null>;
  declare bankAccountHash: CreationOptional<string | null>;
  declare bankVerifiedBy: CreationOptional<number | null>;
  declare bankVerifiedAt: CreationOptional<Date | null>;
  declare pendingBankAccountHolder: CreationOptional<string | null>;
  declare pendingBankIfsc: CreationOptional<string | null>;
  declare pendingBankAccountNumberEnc: CreationOptional<Buffer | null>;
  declare pendingBankAccountLast4: CreationOptional<string | null>;
  declare pendingBankAccountHash: CreationOptional<string | null>;
  declare pendingBankRequestedBy: CreationOptional<number | null>;
  declare pendingBankRequestedAt: CreationOptional<Date | null>;
  declare portalStatus: CreationOptional<PortalStatus>;
  declare portalUserId: CreationOptional<number | null>;
  declare portalInvitationId: CreationOptional<number | null>;
  declare notes: CreationOptional<string | null>;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
  declare deletedAt: CreationOptional<Date | null>;

  static initModel(sequelize: Sequelize): void {
    const str = (n: number) => ({ type: DataTypes.STRING(n), allowNull: true, defaultValue: null });
    const chr = (n: number) => ({ type: DataTypes.CHAR(n), allowNull: true, defaultValue: null });
    const date = () => ({ type: DataTypes.DATEONLY, allowNull: true, defaultValue: null });
    Vendor.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        codeSeq: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
        vendorCode: { type: DataTypes.STRING(12), allowNull: false },
        legalName: { type: DataTypes.STRING(200), allowNull: false },
        tradeName: str(200),
        entityType: { type: DataTypes.STRING(20), allowNull: false },
        primaryCategory: { type: DataTypes.STRING(30), allowNull: false },
        otherCategories: { type: DataTypes.JSON, allowNull: true, defaultValue: null },
        gstRegistrationType: { type: DataTypes.STRING(15), allowNull: false, defaultValue: 'UNREGISTERED' },
        gstin: chr(15),
        pan: chr(10),
        msmeUdyamNo: str(19),
        contactName: { type: DataTypes.STRING(120), allowNull: false },
        mobile: { type: DataTypes.CHAR(10), allowNull: false },
        altMobile: chr(10),
        email: str(254),
        addressLine1: str(200),
        addressLine2: str(200),
        city: str(80),
        stateCode: { type: DataTypes.CHAR(2), allowNull: false },
        pincode: chr(6),
        defaultTdsSection: { type: DataTypes.STRING(6), allowNull: false, defaultValue: 'NONE' },
        defaultTdsRatePct: { type: DataTypes.DECIMAL(9, 4), allowNull: true, defaultValue: null },
        paymentTermsDays: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: false, defaultValue: 30 },
        status: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'ACTIVE' },
        statusReason: str(500),
        statusChangedAt: dateColumn(),
        blacklistedUntil: date(),
        kycDocuments: { type: DataTypes.JSON, allowNull: false, defaultValue: [] },
        kycNextExpiryOn: date(),
        kycHasExpired: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        ratingAvg: { type: DataTypes.DECIMAL(9, 4), allowNull: true, defaultValue: null },
        ratingCount: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
        bankStatus: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'NONE' },
        bankAccountHolder: str(150),
        bankIfsc: chr(11),
        bankAccountNumberEnc: { type: DataTypes.BLOB, allowNull: true, defaultValue: null },
        bankAccountLast4: chr(4),
        bankAccountHash: chr(64),
        bankVerifiedBy: fkColumn(true),
        bankVerifiedAt: dateColumn(),
        pendingBankAccountHolder: str(150),
        pendingBankIfsc: chr(11),
        pendingBankAccountNumberEnc: { type: DataTypes.BLOB, allowNull: true, defaultValue: null },
        pendingBankAccountLast4: chr(4),
        pendingBankAccountHash: chr(64),
        pendingBankRequestedBy: fkColumn(true),
        pendingBankRequestedAt: dateColumn(),
        portalStatus: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'NONE' },
        portalUserId: fkColumn(true),
        portalInvitationId: fkColumn(true),
        notes: str(1000),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
        deletedAt: dateColumn(),
      },
      {
        sequelize,
        tableName: 'vendors',
        paranoid: true,
        defaultScope: {
          attributes: { exclude: ['bankAccountNumberEnc', 'pendingBankAccountNumberEnc'] },
        },
        scopes: { withBankSecret: { attributes: { include: [] } } },
      },
    );
  }
}
