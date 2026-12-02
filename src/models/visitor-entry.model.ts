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
  Destination,
  VisitorType,
  EntryStatus,
  EntrySource,
  DecisionSource,
  SyncConflict,
} from '../modules/gate/gate.constants';

/** Module 17 section 7.4: one visit (walk-in or pass admit). */
export class VisitorEntry extends Model<
  InferAttributes<VisitorEntry>,
  InferCreationAttributes<VisitorEntry>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare visitorId: number;
  declare destination: CreationOptional<Destination>;
  declare unitId: number | null;
  declare groupKey: string | null;
  declare visitorType: VisitorType;
  declare purpose: string | null;
  declare guestCount: CreationOptional<number>;
  declare vehicleNumber: string | null;
  declare photoFileId: number | null;
  declare status: EntryStatus;
  declare source: CreationOptional<EntrySource>;
  declare passId: number | null;
  declare decisionSource: DecisionSource | null;
  declare decidedByUserId: number | null;
  declare decidedByName: string | null;
  declare decidedAt: Date | null;
  declare decisionNote: string | null;
  declare approvalRequestedAt: Date | null;
  declare approvalExpiresAt: Date | null;
  declare approvalRequestCount: CreationOptional<number>;
  declare approverCount: CreationOptional<number>;
  declare entryGateNodeId: number;
  declare exitGateNodeId: number | null;
  declare guardDeviceId: number | null;
  declare checkedInAt: Date | null;
  declare checkedInBy: number | null;
  declare checkedOutAt: Date | null;
  declare checkedOutBy: number | null;
  declare expectedMinutes: number | null;
  declare isOvernight: CreationOptional<boolean>;
  declare overstayAlertedAt: Date | null;
  declare blacklistEntryId: number | null;
  declare clientEventId: string | null;
  declare deviceRecordedAt: Date | null;
  declare offlineCaptured: CreationOptional<boolean>;
  declare syncConflict: SyncConflict | null;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    VisitorEntry.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        visitorId: fkColumn(false),
        destination: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'UNIT' },
        unitId: fkColumn(true),
        groupKey: { type: DataTypes.CHAR(36), allowNull: true, defaultValue: null },
        visitorType: { type: DataTypes.STRING(10), allowNull: false },
        purpose: { type: DataTypes.STRING(120), allowNull: true, defaultValue: null },
        guestCount: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: false, defaultValue: 1 },
        vehicleNumber: { type: DataTypes.STRING(12), allowNull: true, defaultValue: null },
        photoFileId: fkColumn(true),
        status: { type: DataTypes.STRING(12), allowNull: false },
        source: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'WALK_IN' },
        passId: fkColumn(true),
        decisionSource: { type: DataTypes.STRING(16), allowNull: true, defaultValue: null },
        decidedByUserId: fkColumn(true),
        decidedByName: { type: DataTypes.STRING(120), allowNull: true, defaultValue: null },
        decidedAt: dateColumn(),
        decisionNote: { type: DataTypes.STRING(300), allowNull: true, defaultValue: null },
        approvalRequestedAt: dateColumn(),
        approvalExpiresAt: dateColumn(),
        approvalRequestCount: { type: DataTypes.TINYINT.UNSIGNED, allowNull: false, defaultValue: 0 },
        approverCount: { type: DataTypes.TINYINT.UNSIGNED, allowNull: false, defaultValue: 0 },
        entryGateNodeId: fkColumn(false),
        exitGateNodeId: fkColumn(true),
        guardDeviceId: fkColumn(true),
        checkedInAt: dateColumn(),
        checkedInBy: fkColumn(true),
        checkedOutAt: dateColumn(),
        checkedOutBy: fkColumn(true),
        expectedMinutes: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: true, defaultValue: null },
        isOvernight: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        overstayAlertedAt: dateColumn(),
        blacklistEntryId: fkColumn(true),
        clientEventId: { type: DataTypes.CHAR(36), allowNull: true, defaultValue: null },
        deviceRecordedAt: dateColumn(),
        offlineCaptured: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        syncConflict: { type: DataTypes.STRING(16), allowNull: true, defaultValue: null },
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'visitor_entries' },
    );
  }
}
