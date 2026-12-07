import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { dateColumn, fkColumn, idColumn, timestampColumns } from './_columns';
import type { OrderType, PoStatus } from '../modules/vendors/vendors.constants';

/** One quotation snapshot of a PO (BR-21-24). */
export interface PoQuotation {
  vendorId?: number | null;
  vendorName: string;
  amountPaise: number;
  validUntil?: string | null;
  fileId?: number | null;
  note?: string | null;
}

/**
 * Module 21 section 7.3: a purchase order. Versioned, not paranoid (DRAFT / REJECTED without a number are hard-deleted with their lines,
 * BR-21-23). Amounts are integer paise computed by the server (BR-21-21). `approvalRequestId` is module 14's request (no FK).
 */
export class PurchaseOrder extends Model<
  InferAttributes<PurchaseOrder>,
  InferCreationAttributes<PurchaseOrder>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare poNumber: CreationOptional<string | null>;
  declare vendorId: number;
  declare vendorContractId: CreationOptional<number | null>;
  declare title: string;
  declare description: CreationOptional<string | null>;
  declare orderType: CreationOptional<OrderType>;
  declare isInterState: CreationOptional<boolean>;
  declare expectedDeliveryDate: CreationOptional<string | null>;
  declare deliveryLocationNodeId: CreationOptional<number | null>;
  declare ledgerAccountCode: CreationOptional<string | null>;
  declare terms: CreationOptional<string | null>;
  declare subtotalPaise: CreationOptional<number>;
  declare cgstPaise: CreationOptional<number>;
  declare sgstPaise: CreationOptional<number>;
  declare igstPaise: CreationOptional<number>;
  declare totalPaise: CreationOptional<number>;
  declare receivedValuePaise: CreationOptional<number>;
  declare billedTaxablePaise: CreationOptional<number>;
  declare quotations: CreationOptional<PoQuotation[] | null>;
  declare selectedQuotationNo: CreationOptional<number | null>;
  declare quotationJustification: CreationOptional<string | null>;
  declare status: CreationOptional<PoStatus>;
  declare approvalRequestId: CreationOptional<number | null>;
  declare decisionReason: CreationOptional<string | null>;
  declare orderDate: CreationOptional<string | null>;
  declare approvedAt: CreationOptional<Date | null>;
  declare issuedAt: CreationOptional<Date | null>;
  declare issuedBy: CreationOptional<number | null>;
  declare lastReceivedOn: CreationOptional<string | null>;
  declare cancelledAt: CreationOptional<Date | null>;
  declare cancelReason: CreationOptional<string | null>;
  declare closedAt: CreationOptional<Date | null>;
  declare closeReason: CreationOptional<string | null>;
  declare pdfFileId: CreationOptional<number | null>;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    const str = (n: number) => ({ type: DataTypes.STRING(n), allowNull: true, defaultValue: null });
    const date = () => ({ type: DataTypes.DATEONLY, allowNull: true, defaultValue: null });
    const money = () => ({ type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 });
    PurchaseOrder.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        poNumber: str(30),
        vendorId: fkColumn(false),
        vendorContractId: fkColumn(true),
        title: { type: DataTypes.STRING(150), allowNull: false },
        description: str(2000),
        orderType: { type: DataTypes.STRING(8), allowNull: false, defaultValue: 'GOODS' },
        isInterState: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        expectedDeliveryDate: date(),
        deliveryLocationNodeId: fkColumn(true),
        ledgerAccountCode: str(20),
        terms: str(2000),
        subtotalPaise: money(),
        cgstPaise: money(),
        sgstPaise: money(),
        igstPaise: money(),
        totalPaise: money(),
        receivedValuePaise: money(),
        billedTaxablePaise: money(),
        quotations: { type: DataTypes.JSON, allowNull: true, defaultValue: null },
        selectedQuotationNo: { type: DataTypes.TINYINT.UNSIGNED, allowNull: true, defaultValue: null },
        quotationJustification: str(1000),
        status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'DRAFT' },
        approvalRequestId: fkColumn(true),
        decisionReason: str(500),
        orderDate: date(),
        approvedAt: dateColumn(),
        issuedAt: dateColumn(),
        issuedBy: fkColumn(true),
        lastReceivedOn: date(),
        cancelledAt: dateColumn(),
        cancelReason: str(500),
        closedAt: dateColumn(),
        closeReason: str(500),
        pdfFileId: fkColumn(true),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'purchase_orders' },
    );
  }
}
