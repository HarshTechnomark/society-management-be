import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { dateColumn, fkColumn, idColumn, timestampColumns } from './_columns';
import type { StickerStatus, TagType } from '../modules/parking/parking.constants';

/**
 * Module 19 section 7.4: a sticker, RFID tag or FASTag link of a vehicle. History: only ISSUED rows move (6.4). The generated keys
 * `activeVehicleTagKey` and `activeFastagKey` (BR-19-35, BR-19-36) are not mapped.
 */
export class VehicleSticker extends Model<
  InferAttributes<VehicleSticker>,
  InferCreationAttributes<VehicleSticker>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare vehicleId: number;
  declare unitId: number;
  declare tagType: CreationOptional<TagType>;
  declare stickerNo: string;
  declare rfidUid: CreationOptional<string | null>;
  declare fastagId: CreationOptional<string | null>;
  declare status: CreationOptional<StickerStatus>;
  declare issuedOn: string;
  declare validTo: CreationOptional<string | null>;
  declare returnedOn: CreationOptional<string | null>;
  declare lostReportedOn: CreationOptional<string | null>;
  declare revokedAt: CreationOptional<Date | null>;
  declare revokeReason: CreationOptional<string | null>;
  declare replacedById: CreationOptional<number | null>;
  declare feePaise: CreationOptional<number>;
  declare feeInvoiceId: CreationOptional<number | null>;
  declare renewalReminderFor: CreationOptional<string | null>;
  declare note: CreationOptional<string | null>;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    const str = (n: number) => ({ type: DataTypes.STRING(n), allowNull: true, defaultValue: null });
    const date = () => ({ type: DataTypes.DATEONLY, allowNull: true, defaultValue: null });
    VehicleSticker.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        vehicleId: fkColumn(false),
        unitId: fkColumn(false),
        tagType: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'STICKER' },
        stickerNo: { type: DataTypes.STRING(30), allowNull: false },
        rfidUid: str(64),
        fastagId: str(32),
        status: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'ISSUED' },
        issuedOn: { type: DataTypes.DATEONLY, allowNull: false },
        validTo: date(),
        returnedOn: date(),
        lostReportedOn: date(),
        revokedAt: dateColumn(),
        revokeReason: str(300),
        replacedById: fkColumn(true),
        feePaise: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
        feeInvoiceId: fkColumn(true),
        renewalReminderFor: date(),
        note: str(200),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'vehicle_stickers' },
    );
  }
}
