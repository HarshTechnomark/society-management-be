import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { dateColumn, fkColumn, idColumn, timestampColumns } from './_columns';
import type { BillingCycle, ContractStatus, ContractType } from '../modules/vendors/vendors.constants';

/**
 * Module 21 section 7.2: an AMC or service contract. Versioned, not paranoid (DRAFT rows are hard-deleted). `reminderDays` is the stored
 * descending list (`'60,30,7'`, BR-21-17).
 */
export class VendorContract extends Model<
  InferAttributes<VendorContract>,
  InferCreationAttributes<VendorContract>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare vendorId: number;
  declare contractRef: CreationOptional<string | null>;
  declare title: string;
  declare contractType: ContractType;
  declare scope: CreationOptional<string | null>;
  declare startDate: string;
  declare endDate: string;
  declare valuePaise: CreationOptional<number>;
  declare gstIncluded: CreationOptional<boolean>;
  declare billingCycle: CreationOptional<BillingCycle>;
  declare installmentPaise: CreationOptional<number | null>;
  declare slaResponseHours: CreationOptional<number | null>;
  declare slaResolutionHours: CreationOptional<number | null>;
  declare visitsPerYear: CreationOptional<number | null>;
  declare penaltyTerms: CreationOptional<string | null>;
  declare reminderDays: string;
  declare lastReminderDays: CreationOptional<number | null>;
  declare status: CreationOptional<ContractStatus>;
  declare previousContractId: CreationOptional<number | null>;
  declare activatedAt: CreationOptional<Date | null>;
  declare activatedBy: CreationOptional<number | null>;
  declare terminatedOn: CreationOptional<string | null>;
  declare terminationReason: CreationOptional<string | null>;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    const str = (n: number) => ({ type: DataTypes.STRING(n), allowNull: true, defaultValue: null });
    const small = () => ({ type: DataTypes.SMALLINT.UNSIGNED, allowNull: true, defaultValue: null });
    VendorContract.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        vendorId: fkColumn(false),
        contractRef: str(40),
        title: { type: DataTypes.STRING(150), allowNull: false },
        contractType: { type: DataTypes.STRING(12), allowNull: false },
        scope: str(2000),
        startDate: { type: DataTypes.DATEONLY, allowNull: false },
        endDate: { type: DataTypes.DATEONLY, allowNull: false },
        valuePaise: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
        gstIncluded: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        billingCycle: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'ANNUAL' },
        installmentPaise: { type: DataTypes.BIGINT, allowNull: true, defaultValue: null },
        slaResponseHours: small(),
        slaResolutionHours: small(),
        visitsPerYear: small(),
        penaltyTerms: str(1000),
        reminderDays: { type: DataTypes.STRING(12), allowNull: false },
        lastReminderDays: small(),
        status: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'DRAFT' },
        previousContractId: fkColumn(true),
        activatedAt: dateColumn(),
        activatedBy: fkColumn(true),
        terminatedOn: { type: DataTypes.DATEONLY, allowNull: true, defaultValue: null },
        terminationReason: str(500),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'vendor_contracts' },
    );
  }
}
