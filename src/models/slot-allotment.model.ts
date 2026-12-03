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
  AllotmentSource,
  AllotmentStatus,
  ChargeMode,
  EndReason,
  Tenure,
} from '../modules/parking/parking.constants';

/**
 * Module 19 section 7.2: a holder (OWNED, SOCIETY_ALLOTTED), rental (RENTED) or guest (GUEST) allotment of a slot. Rows are history: never deleted
 * except by the module 05 purge (raw SQL), so `destroy` refuses. `activeVisitorKey` (generated, BR-19-32) is not mapped. DATE columns are
 * `YYYY-MM-DD` strings.
 */
export class SlotAllotment extends Model<
  InferAttributes<SlotAllotment>,
  InferCreationAttributes<SlotAllotment>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare slotId: number;
  declare unitId: number | null;
  declare tenure: Tenure;
  declare source: CreationOptional<AllotmentSource>;
  declare status: AllotmentStatus;
  declare parentAllotmentId: CreationOptional<number | null>;
  declare previousAllotmentId: CreationOptional<number | null>;
  declare fromDate: string;
  declare toDate: CreationOptional<string | null>;
  declare guestStartsAt: CreationOptional<Date | null>;
  declare guestEndsAt: CreationOptional<Date | null>;
  declare guestCheckedInAt: CreationOptional<Date | null>;
  declare guestCheckedOutAt: CreationOptional<Date | null>;
  declare guestRegNo: CreationOptional<string | null>;
  declare guestName: CreationOptional<string | null>;
  declare visitorEntryId: CreationOptional<number | null>;
  declare overstayAlertedAt: CreationOptional<Date | null>;
  declare reason: CreationOptional<string | null>;
  declare documentFileId: CreationOptional<number | null>;
  declare chargeMode: CreationOptional<ChargeMode>;
  declare monthlyChargePaise: CreationOptional<number>;
  declare lastBilledMonth: CreationOptional<string | null>;
  declare evLastBilledMonth: CreationOptional<string | null>;
  declare oneTimeChargePaise: CreationOptional<number>;
  declare oneTimeInvoiceId: CreationOptional<number | null>;
  declare endReason: CreationOptional<EndReason | null>;
  declare endNote: CreationOptional<string | null>;
  declare endedAt: CreationOptional<Date | null>;
  declare endedBy: CreationOptional<number | null>;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    const money = () => ({ type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 });
    const str = (n: number) => ({ type: DataTypes.STRING(n), allowNull: true, defaultValue: null });
    const refuse = () => {
      throw new Error('slot allotments are never deleted (only the module 05 purge removes them)');
    };
    SlotAllotment.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        slotId: fkColumn(false),
        unitId: fkColumn(true),
        tenure: { type: DataTypes.STRING(20), allowNull: false },
        source: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'ADMIN' },
        status: { type: DataTypes.STRING(12), allowNull: false },
        parentAllotmentId: fkColumn(true),
        previousAllotmentId: fkColumn(true),
        fromDate: { type: DataTypes.DATEONLY, allowNull: false },
        toDate: { type: DataTypes.DATEONLY, allowNull: true, defaultValue: null },
        guestStartsAt: dateColumn(),
        guestEndsAt: dateColumn(),
        guestCheckedInAt: dateColumn(),
        guestCheckedOutAt: dateColumn(),
        guestRegNo: str(12),
        guestName: str(80),
        visitorEntryId: fkColumn(true),
        overstayAlertedAt: dateColumn(),
        reason: str(200),
        documentFileId: fkColumn(true),
        chargeMode: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'NONE' },
        monthlyChargePaise: money(),
        lastBilledMonth: { type: DataTypes.CHAR(7), allowNull: true, defaultValue: null },
        evLastBilledMonth: { type: DataTypes.CHAR(7), allowNull: true, defaultValue: null },
        oneTimeChargePaise: money(),
        oneTimeInvoiceId: fkColumn(true),
        endReason: str(16),
        endNote: str(300),
        endedAt: dateColumn(),
        endedBy: fkColumn(true),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      {
        sequelize,
        tableName: 'slot_allotments',
        hooks: { beforeDestroy: refuse, beforeBulkDestroy: refuse },
      },
    );
  }
}
