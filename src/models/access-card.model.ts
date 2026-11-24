import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { dateColumn, fkColumn, idColumn, timestampColumns } from './_columns';
import type { CardHolderType, CardStatus, GateDepositStatus } from '../modules/gate/gate.constants';

/** Module 17 section 7.13: one issue of a physical access card. `activeCardKey` and `activeRfidKey` (generated) are not mapped. */
export class AccessCard extends Model<InferAttributes<AccessCard>, InferCreationAttributes<AccessCard>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare cardNumber: string;
  declare rfidUid: string | null;
  declare holderType: CardHolderType;
  declare holderName: string;
  declare holderUserId: number | null;
  declare unitId: number | null;
  declare zoneNodeIds: CreationOptional<number[]>;
  declare status: CardStatus;
  declare validUntil: string | null;
  declare depositPaise: CreationOptional<number>;
  declare depositId: number | null;
  declare depositStatus: CreationOptional<GateDepositStatus>;
  declare depositRefundedPaise: CreationOptional<number>;
  declare replacementFeePaise: CreationOptional<number>;
  declare replacementInvoiceId: number | null;
  declare replacesCardId: number | null;
  declare issuedAt: Date | null;
  declare issuedBy: number | null;
  declare returnedAt: Date | null;
  declare returnedTo: number | null;
  declare lostReportedAt: Date | null;
  declare lostNote: string | null;
  declare blockedAt: Date | null;
  declare blockReason: string | null;
  declare cancelledAt: Date | null;
  declare cancelReason: string | null;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    AccessCard.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        cardNumber: { type: DataTypes.STRING(32), allowNull: false },
        rfidUid: { type: DataTypes.STRING(32), allowNull: true, defaultValue: null },
        holderType: { type: DataTypes.STRING(10), allowNull: false },
        holderName: { type: DataTypes.STRING(120), allowNull: false },
        holderUserId: fkColumn(true),
        unitId: fkColumn(true),
        zoneNodeIds: { type: DataTypes.JSON, allowNull: false, defaultValue: () => [] },
        status: { type: DataTypes.STRING(16), allowNull: false },
        validUntil: { type: DataTypes.DATEONLY, allowNull: true, defaultValue: null },
        depositPaise: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
        depositId: fkColumn(true),
        depositStatus: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'NONE' },
        depositRefundedPaise: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
        replacementFeePaise: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
        replacementInvoiceId: fkColumn(true),
        replacesCardId: fkColumn(true),
        issuedAt: dateColumn(),
        issuedBy: fkColumn(true),
        returnedAt: dateColumn(),
        returnedTo: fkColumn(true),
        lostReportedAt: dateColumn(),
        lostNote: { type: DataTypes.STRING(300), allowNull: true, defaultValue: null },
        blockedAt: dateColumn(),
        blockReason: { type: DataTypes.STRING(300), allowNull: true, defaultValue: null },
        cancelledAt: dateColumn(),
        cancelReason: { type: DataTypes.STRING(300), allowNull: true, defaultValue: null },
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'access_cards' },
    );
  }
}
