import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { dateColumn, fkColumn, idColumn, timestampColumns } from './_columns';
import type { PassType, HostType, VisitorType, PassStatus } from '../modules/gate/gate.constants';

/** Module 17 section 7.2: pre-approved one-time or recurring pass. `activeCodeKey` (generated) is not mapped; `codeEnc` is never logged or audited. */
export class VisitorPass extends Model<InferAttributes<VisitorPass>, InferCreationAttributes<VisitorPass>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare passType: PassType;
  declare hostType: CreationOptional<HostType>;
  declare unitId: number | null;
  declare hostUserId: number;
  declare visitorType: VisitorType;
  declare visitorName: string;
  declare visitorMobile: string | null;
  declare visitorId: number | null;
  declare purpose: string | null;
  declare guestCount: CreationOptional<number>;
  declare validFrom: Date | null;
  declare validUntil: Date | null;
  declare maxEntries: number | null;
  declare startDate: string | null;
  declare endDate: string | null;
  declare daysOfWeek: number | null;
  declare windowStart: string | null;
  declare windowEnd: string | null;
  declare entriesUsed: CreationOptional<number>;
  declare lastUsedAt: Date | null;
  declare lastUsedDate: string | null;
  declare codeHash: string;
  declare codeEnc: string;
  declare qrNonce: string;
  declare status: CreationOptional<PassStatus>;
  declare notifyOnEntry: CreationOptional<boolean>;
  declare noteForGuard: string | null;
  declare cancelledAt: Date | null;
  declare cancelledBy: number | null;
  declare cancelReason: string | null;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    VisitorPass.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        passType: { type: DataTypes.STRING(10), allowNull: false },
        hostType: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'UNIT' },
        unitId: fkColumn(true),
        hostUserId: fkColumn(false),
        visitorType: { type: DataTypes.STRING(10), allowNull: false },
        visitorName: { type: DataTypes.STRING(120), allowNull: false },
        visitorMobile: { type: DataTypes.CHAR(10), allowNull: true, defaultValue: null },
        visitorId: fkColumn(true),
        purpose: { type: DataTypes.STRING(120), allowNull: true, defaultValue: null },
        guestCount: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: false, defaultValue: 1 },
        validFrom: dateColumn(),
        validUntil: dateColumn(),
        maxEntries: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: true, defaultValue: null },
        startDate: { type: DataTypes.DATEONLY, allowNull: true, defaultValue: null },
        endDate: { type: DataTypes.DATEONLY, allowNull: true, defaultValue: null },
        daysOfWeek: { type: DataTypes.TINYINT.UNSIGNED, allowNull: true, defaultValue: null },
        windowStart: { type: DataTypes.TIME, allowNull: true, defaultValue: null },
        windowEnd: { type: DataTypes.TIME, allowNull: true, defaultValue: null },
        entriesUsed: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: false, defaultValue: 0 },
        lastUsedAt: dateColumn(),
        lastUsedDate: { type: DataTypes.DATEONLY, allowNull: true, defaultValue: null },
        codeHash: { type: DataTypes.CHAR(64), allowNull: false },
        codeEnc: { type: DataTypes.STRING(120), allowNull: false },
        qrNonce: { type: DataTypes.CHAR(22), allowNull: false },
        status: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'ACTIVE' },
        notifyOnEntry: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
        noteForGuard: { type: DataTypes.STRING(200), allowNull: true, defaultValue: null },
        cancelledAt: dateColumn(),
        cancelledBy: fkColumn(true),
        cancelReason: { type: DataTypes.STRING(200), allowNull: true, defaultValue: null },
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'visitor_passes' },
    );
  }
}
