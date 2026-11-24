import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { dateColumn, fkColumn, idColumn, timestampColumns } from './_columns';
import type { KeyToType, KeyStatus, GateDepositStatus } from '../modules/gate/gate.constants';

/** Module 17 section 7.14: one handover of a common-area key. `openTagKey` (generated) is not mapped. */
export class KeyRegisterEntry extends Model<
  InferAttributes<KeyRegisterEntry>,
  InferCreationAttributes<KeyRegisterEntry>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare keyLabel: string;
  declare keyTag: string;
  declare locationNodeId: number | null;
  declare issuedToType: KeyToType;
  declare issuedToName: string;
  declare issuedToMobile: string | null;
  declare issuedToUserId: number | null;
  declare unitId: number | null;
  declare purpose: string;
  declare issuedAt: Date;
  declare issuedByUserId: number;
  declare issuedGateNodeId: number | null;
  declare dueBackAt: Date;
  declare status: CreationOptional<KeyStatus>;
  declare returnedAt: Date | null;
  declare receivedByUserId: number | null;
  declare returnNote: string | null;
  declare lostAt: Date | null;
  declare lostNote: string | null;
  declare overdueAlertedAt: Date | null;
  declare depositPaise: CreationOptional<number>;
  declare depositId: number | null;
  declare depositStatus: CreationOptional<GateDepositStatus>;
  declare depositRefundedPaise: CreationOptional<number>;
  declare clientEventId: string | null;
  declare deviceRecordedAt: Date | null;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    KeyRegisterEntry.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        keyLabel: { type: DataTypes.STRING(60), allowNull: false },
        keyTag: { type: DataTypes.STRING(20), allowNull: false },
        locationNodeId: fkColumn(true),
        issuedToType: { type: DataTypes.STRING(10), allowNull: false },
        issuedToName: { type: DataTypes.STRING(120), allowNull: false },
        issuedToMobile: { type: DataTypes.CHAR(10), allowNull: true, defaultValue: null },
        issuedToUserId: fkColumn(true),
        unitId: fkColumn(true),
        purpose: { type: DataTypes.STRING(200), allowNull: false },
        issuedAt: dateColumn(false),
        issuedByUserId: fkColumn(false),
        issuedGateNodeId: fkColumn(true),
        dueBackAt: dateColumn(false),
        status: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'OUT' },
        returnedAt: dateColumn(),
        receivedByUserId: fkColumn(true),
        returnNote: { type: DataTypes.STRING(300), allowNull: true, defaultValue: null },
        lostAt: dateColumn(),
        lostNote: { type: DataTypes.STRING(300), allowNull: true, defaultValue: null },
        overdueAlertedAt: dateColumn(),
        depositPaise: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
        depositId: fkColumn(true),
        depositStatus: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'NONE' },
        depositRefundedPaise: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
        clientEventId: { type: DataTypes.CHAR(36), allowNull: true, defaultValue: null },
        deviceRecordedAt: dateColumn(),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'key_register_entries' },
    );
  }
}
