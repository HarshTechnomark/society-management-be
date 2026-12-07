import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { dateColumn, fkColumn, idColumn, timestampColumns } from './_columns';
import type { BillStatus, MatchStatus, TdsSection } from '../modules/vendors/vendors.constants';

/** One payment recorded by module 13 (BR-21-42); `at` is an ISO instant. */
export interface BillPayment {
  expenseId: number;
  amountPaise: number;
  at: string;
}

/**
 * Module 21 section 7.5: a vendor bill. Versioned; hard-deleted only in DRAFT / REJECTED without a number (BR-21-39). The generated
 * `vendorInvoiceNoKey` and `outstandingPaise` are not mapped: `outstandingPaise` = `netPayablePaise − paidPaise` (use `outstandingOf`).
 */
export class VendorBill extends Model<InferAttributes<VendorBill>, InferCreationAttributes<VendorBill>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare billNo: CreationOptional<string | null>;
  declare vendorId: number;
  declare purchaseOrderId: CreationOptional<number | null>;
  declare vendorContractId: CreationOptional<number | null>;
  declare vendorInvoiceNo: string;
  declare billDate: string;
  declare financialYear: string;
  declare dueDate: string;
  declare description: CreationOptional<string | null>;
  declare ledgerAccountCode: string;
  declare isInterState: CreationOptional<boolean>;
  declare taxableValuePaise: number;
  declare cgstPaise: CreationOptional<number>;
  declare sgstPaise: CreationOptional<number>;
  declare igstPaise: CreationOptional<number>;
  declare roundOffPaise: CreationOptional<number>;
  declare totalPaise: number;
  declare itcEligible: CreationOptional<boolean>;
  declare claimedGstPaise: CreationOptional<number>;
  declare tdsSection: CreationOptional<TdsSection>;
  declare tdsRatePct: CreationOptional<string>;
  declare tdsSuggestedPaise: CreationOptional<number>;
  declare tdsPaise: CreationOptional<number>;
  declare tdsOverrideReason: CreationOptional<string | null>;
  declare netPayablePaise: number;
  declare paidPaise: CreationOptional<number>;
  declare payments: CreationOptional<BillPayment[]>;
  declare matchStatus: CreationOptional<MatchStatus>;
  declare billableTaxablePaise: CreationOptional<number | null>;
  declare varianceReason: CreationOptional<string | null>;
  declare status: CreationOptional<BillStatus>;
  declare approvalRequestId: CreationOptional<number | null>;
  declare decisionReason: CreationOptional<string | null>;
  declare postedOn: CreationOptional<string | null>;
  declare journalEntryId: CreationOptional<number | null>;
  declare approvedAt: CreationOptional<Date | null>;
  declare cancelledAt: CreationOptional<Date | null>;
  declare cancelledBy: CreationOptional<number | null>;
  declare cancelReason: CreationOptional<string | null>;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    const str = (n: number) => ({ type: DataTypes.STRING(n), allowNull: true, defaultValue: null });
    const money = () => ({ type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 });
    VendorBill.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        billNo: str(30),
        vendorId: fkColumn(false),
        purchaseOrderId: fkColumn(true),
        vendorContractId: fkColumn(true),
        vendorInvoiceNo: { type: DataTypes.STRING(40), allowNull: false },
        billDate: { type: DataTypes.DATEONLY, allowNull: false },
        financialYear: { type: DataTypes.CHAR(7), allowNull: false },
        dueDate: { type: DataTypes.DATEONLY, allowNull: false },
        description: str(500),
        ledgerAccountCode: { type: DataTypes.STRING(20), allowNull: false },
        isInterState: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        taxableValuePaise: { type: DataTypes.BIGINT, allowNull: false },
        cgstPaise: money(),
        sgstPaise: money(),
        igstPaise: money(),
        roundOffPaise: money(),
        totalPaise: { type: DataTypes.BIGINT, allowNull: false },
        itcEligible: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
        claimedGstPaise: money(),
        tdsSection: { type: DataTypes.STRING(6), allowNull: false, defaultValue: 'NONE' },
        tdsRatePct: { type: DataTypes.DECIMAL(9, 4), allowNull: false, defaultValue: '0.0000' },
        tdsSuggestedPaise: money(),
        tdsPaise: money(),
        tdsOverrideReason: str(500),
        netPayablePaise: { type: DataTypes.BIGINT, allowNull: false },
        paidPaise: money(),
        payments: { type: DataTypes.JSON, allowNull: false, defaultValue: [] },
        matchStatus: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'NOT_APPLICABLE' },
        billableTaxablePaise: { type: DataTypes.BIGINT, allowNull: true, defaultValue: null },
        varianceReason: str(500),
        status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'DRAFT' },
        approvalRequestId: fkColumn(true),
        decisionReason: str(500),
        postedOn: { type: DataTypes.DATEONLY, allowNull: true, defaultValue: null },
        journalEntryId: fkColumn(true),
        approvedAt: dateColumn(),
        cancelledAt: dateColumn(),
        cancelledBy: fkColumn(true),
        cancelReason: str(500),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'vendor_bills' },
    );
  }
}
