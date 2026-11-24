import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { dateColumn, fkColumn, idColumn, timestampColumns } from './_columns';
import type { DeviceType, DeviceStatus } from '../modules/gate/gate.constants';
import type { GuardPin } from '../modules/gate/gate.types';

/** Module 17 section 7.3: a paired gate tablet or phone. `guardPins` holds argon2id PIN hashes and is never returned by any API; `activeNameKey` (generated) is not mapped. */
export class GuardDevice extends Model<InferAttributes<GuardDevice>, InferCreationAttributes<GuardDevice>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare name: string;
  declare deviceType: CreationOptional<DeviceType>;
  declare gateNodeId: number | null;
  declare status: CreationOptional<DeviceStatus>;
  declare pairingCodeHash: string | null;
  declare pairingCodeExpiresAt: Date | null;
  declare deviceTokenHash: string | null;
  declare pairedAt: Date | null;
  declare pairedFromIp: string | null;
  declare userAgent: string | null;
  declare appVersion: string | null;
  declare lastSeenAt: Date | null;
  declare lastIp: string | null;
  declare pendingQueueSize: CreationOptional<number>;
  declare offlineAlertedAt: Date | null;
  declare guardPins: CreationOptional<GuardPin[]>;
  declare revokedAt: Date | null;
  declare revokedBy: number | null;
  declare revokeReason: string | null;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    GuardDevice.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        name: { type: DataTypes.STRING(60), allowNull: false },
        deviceType: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'TABLET' },
        gateNodeId: fkColumn(true),
        status: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'PENDING_PAIRING' },
        pairingCodeHash: { type: DataTypes.CHAR(64), allowNull: true, defaultValue: null },
        pairingCodeExpiresAt: dateColumn(),
        deviceTokenHash: { type: DataTypes.CHAR(64), allowNull: true, defaultValue: null },
        pairedAt: dateColumn(),
        pairedFromIp: { type: DataTypes.STRING(45), allowNull: true, defaultValue: null },
        userAgent: { type: DataTypes.STRING(255), allowNull: true, defaultValue: null },
        appVersion: { type: DataTypes.STRING(20), allowNull: true, defaultValue: null },
        lastSeenAt: dateColumn(),
        lastIp: { type: DataTypes.STRING(45), allowNull: true, defaultValue: null },
        pendingQueueSize: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
        offlineAlertedAt: dateColumn(),
        guardPins: { type: DataTypes.JSON, allowNull: false, defaultValue: () => [] },
        revokedAt: dateColumn(),
        revokedBy: fkColumn(true),
        revokeReason: { type: DataTypes.STRING(300), allowNull: true, defaultValue: null },
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'guard_devices' },
    );
  }
}
