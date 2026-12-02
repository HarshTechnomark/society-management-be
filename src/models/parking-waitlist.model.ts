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
  DrawStatus,
  OfferSource,
  PriorityGroup,
  VehicleClass,
  WaitlistStatus,
} from '../modules/parking/parking.constants';

/**
 * Module 19 section 7.6: a waitlist entry and its lottery draw columns (one draw at a time per row). `queuePosition` is computed on read
 * (BR-19-53). `activeUnitClassKey` (generated, BR-19-52) is not mapped.
 */
export class ParkingWaitlist extends Model<
  InferAttributes<ParkingWaitlist>,
  InferCreationAttributes<ParkingWaitlist>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare unitId: number;
  declare vehicleClass: VehicleClass;
  declare wantsEv: CreationOptional<boolean>;
  declare preferCovered: CreationOptional<boolean>;
  declare preferenceNote: CreationOptional<string | null>;
  declare priorityGroup: PriorityGroup;
  declare status: CreationOptional<WaitlistStatus>;
  declare queuedAt: Date;
  declare requestedByUserId: CreationOptional<number | null>;
  declare offeredSlotId: CreationOptional<number | null>;
  declare offerSource: CreationOptional<OfferSource | null>;
  declare offeredAt: CreationOptional<Date | null>;
  declare offerExpiresAt: CreationOptional<Date | null>;
  declare overrideReason: CreationOptional<string | null>;
  declare allotmentId: CreationOptional<number | null>;
  declare closedAt: CreationOptional<Date | null>;
  declare closedReason: CreationOptional<string | null>;
  declare drawRef: CreationOptional<string | null>;
  declare drawSeed: CreationOptional<string | null>;
  declare drawAlgorithm: CreationOptional<string | null>;
  declare drawSnapshotHash: CreationOptional<string | null>;
  declare drawHash: CreationOptional<string | null>;
  declare drawRank: CreationOptional<number | null>;
  declare drawSlotId: CreationOptional<number | null>;
  declare drawStatus: CreationOptional<DrawStatus | null>;
  declare drawnByUserId: CreationOptional<number | null>;
  declare drawnAt: CreationOptional<Date | null>;
  declare drawResultFileId: CreationOptional<number | null>;
  declare drawDecidedBy: CreationOptional<number | null>;
  declare drawDecidedAt: CreationOptional<Date | null>;
  declare drawRejectReason: CreationOptional<string | null>;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    const str = (n: number) => ({ type: DataTypes.STRING(n), allowNull: true, defaultValue: null });
    const flag = () => ({ type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false });
    ParkingWaitlist.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        unitId: fkColumn(false),
        vehicleClass: { type: DataTypes.STRING(12), allowNull: false },
        wantsEv: flag(),
        preferCovered: flag(),
        preferenceNote: str(200),
        priorityGroup: { type: DataTypes.STRING(12), allowNull: false },
        status: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'WAITING' },
        queuedAt: dateColumn(false),
        requestedByUserId: fkColumn(true),
        offeredSlotId: fkColumn(true),
        offerSource: str(6),
        offeredAt: dateColumn(),
        offerExpiresAt: dateColumn(),
        overrideReason: str(200),
        allotmentId: fkColumn(true),
        closedAt: dateColumn(),
        closedReason: str(300),
        drawRef: str(30),
        drawSeed: str(120),
        drawAlgorithm: str(12),
        drawSnapshotHash: { type: DataTypes.CHAR(64), allowNull: true, defaultValue: null },
        drawHash: { type: DataTypes.CHAR(64), allowNull: true, defaultValue: null },
        drawRank: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: true, defaultValue: null },
        drawSlotId: fkColumn(true),
        drawStatus: str(10),
        drawnByUserId: fkColumn(true),
        drawnAt: dateColumn(),
        drawResultFileId: fkColumn(true),
        drawDecidedBy: fkColumn(true),
        drawDecidedAt: dateColumn(),
        drawRejectReason: str(300),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'parking_waitlist' },
    );
  }
}
