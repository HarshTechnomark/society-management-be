import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { fkColumn, idColumn, timestampColumns } from './_columns';
import type { LineItemType, Uom } from '../modules/vendors/vendors.constants';

/** Module 21 section 7.4: a PO line. Not versioned (lines are replaced as a whole under the PO's version). `gstRatePct` is a string. */
export class PurchaseOrderLine extends Model<
  InferAttributes<PurchaseOrderLine>,
  InferCreationAttributes<PurchaseOrderLine>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare purchaseOrderId: number;
  declare lineNo: number;
  declare itemType: LineItemType;
  declare description: string;
  declare hsnSac: CreationOptional<string | null>;
  declare uom: Uom;
  declare quantityMilli: number;
  declare ratePaise: number;
  declare gstRatePct: CreationOptional<string>;
  declare taxableValuePaise: number;
  declare cgstPaise: CreationOptional<number>;
  declare sgstPaise: CreationOptional<number>;
  declare igstPaise: CreationOptional<number>;
  declare lineTotalPaise: number;
  declare receivedQtyMilli: CreationOptional<number>;
  declare assetId: CreationOptional<number | null>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    const money = () => ({ type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 });
    PurchaseOrderLine.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        purchaseOrderId: fkColumn(false),
        lineNo: { type: DataTypes.TINYINT.UNSIGNED, allowNull: false },
        itemType: { type: DataTypes.STRING(8), allowNull: false },
        description: { type: DataTypes.STRING(300), allowNull: false },
        hsnSac: { type: DataTypes.STRING(8), allowNull: true, defaultValue: null },
        uom: { type: DataTypes.STRING(6), allowNull: false },
        quantityMilli: { type: DataTypes.BIGINT, allowNull: false },
        ratePaise: { type: DataTypes.BIGINT, allowNull: false },
        gstRatePct: { type: DataTypes.DECIMAL(9, 4), allowNull: false, defaultValue: '0.0000' },
        taxableValuePaise: { type: DataTypes.BIGINT, allowNull: false },
        cgstPaise: money(),
        sgstPaise: money(),
        igstPaise: money(),
        lineTotalPaise: { type: DataTypes.BIGINT, allowNull: false },
        receivedQtyMilli: money(),
        assetId: fkColumn(true),
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'purchase_order_lines' },
    );
  }
}
