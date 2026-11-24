import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { dateColumn, fkColumn, idColumn, timestampColumns } from './_columns';
import type { DeliveryStatus, CollectMethod } from '../modules/gate/gate.constants';

/** Module 17 section 7.5: a parcel left at the gate. `collectCodeEnc` is shown to residents of the unit only, never to the gate. */
export class Delivery extends Model<InferAttributes<Delivery>, InferCreationAttributes<Delivery>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare unitId: number;
  declare courierName: string;
  declare recipientName: string | null;
  declare packageCount: CreationOptional<number>;
  declare shelfLabel: string | null;
  declare isPerishable: CreationOptional<boolean>;
  declare photoFileId: number | null;
  declare collectCodeHash: string;
  declare collectCodeEnc: string;
  declare codeAttempts: CreationOptional<number>;
  declare status: CreationOptional<DeliveryStatus>;
  declare receivedAt: Date;
  declare receivedGateNodeId: number;
  declare receivedByUserId: number;
  declare guardDeviceId: number | null;
  declare handoverAllowedUntil: Date | null;
  declare handoverAllowedBy: number | null;
  declare collectedAt: Date | null;
  declare collectedByName: string | null;
  declare collectedByUserId: number | null;
  declare collectMethod: CollectMethod | null;
  declare handedOverByUserId: number | null;
  declare overrideReason: string | null;
  declare returnedAt: Date | null;
  declare returnReason: string | null;
  declare remindersSent: CreationOptional<number>;
  declare lastReminderAt: Date | null;
  declare agedAlertedAt: Date | null;
  declare clientEventId: string | null;
  declare deviceRecordedAt: Date | null;
  declare offlineCaptured: CreationOptional<boolean>;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    Delivery.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        unitId: fkColumn(false),
        courierName: { type: DataTypes.STRING(60), allowNull: false },
        recipientName: { type: DataTypes.STRING(120), allowNull: true, defaultValue: null },
        packageCount: { type: DataTypes.TINYINT.UNSIGNED, allowNull: false, defaultValue: 1 },
        shelfLabel: { type: DataTypes.STRING(20), allowNull: true, defaultValue: null },
        isPerishable: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        photoFileId: fkColumn(true),
        collectCodeHash: { type: DataTypes.CHAR(64), allowNull: false },
        collectCodeEnc: { type: DataTypes.STRING(120), allowNull: false },
        codeAttempts: { type: DataTypes.TINYINT.UNSIGNED, allowNull: false, defaultValue: 0 },
        status: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'AT_GATE' },
        receivedAt: dateColumn(false),
        receivedGateNodeId: fkColumn(false),
        receivedByUserId: fkColumn(false),
        guardDeviceId: fkColumn(true),
        handoverAllowedUntil: dateColumn(),
        handoverAllowedBy: fkColumn(true),
        collectedAt: dateColumn(),
        collectedByName: { type: DataTypes.STRING(120), allowNull: true, defaultValue: null },
        collectedByUserId: fkColumn(true),
        collectMethod: { type: DataTypes.STRING(20), allowNull: true, defaultValue: null },
        handedOverByUserId: fkColumn(true),
        overrideReason: { type: DataTypes.STRING(300), allowNull: true, defaultValue: null },
        returnedAt: dateColumn(),
        returnReason: { type: DataTypes.STRING(300), allowNull: true, defaultValue: null },
        remindersSent: { type: DataTypes.TINYINT.UNSIGNED, allowNull: false, defaultValue: 0 },
        lastReminderAt: dateColumn(),
        agedAlertedAt: dateColumn(),
        clientEventId: { type: DataTypes.CHAR(36), allowNull: true, defaultValue: null },
        deviceRecordedAt: dateColumn(),
        offlineCaptured: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'deliveries' },
    );
  }
}
