import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { dateColumn, fkColumn, idColumn, timestampColumns } from './_columns';
import type { ViolationSource, ViolationStatus, ViolationType } from '../modules/parking/parking.constants';

/**
 * Module 19 section 7.5: a parking violation. `reportedByUserId` and `reporterUnitId` are NEVER sent to the offender flat (BR-19-44): use the
 * DTO helpers, never `toJSON()`. `photoFileIds` is a JSON array of 0–5 file ids (empty only after photo retention).
 */
export class ParkingViolation extends Model<
  InferAttributes<ParkingViolation>,
  InferCreationAttributes<ParkingViolation>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare violationNo: string;
  declare violationType: ViolationType;
  declare source: ViolationSource;
  declare reportedByUserId: number | null;
  declare reporterUnitId: CreationOptional<number | null>;
  declare slotId: CreationOptional<number | null>;
  declare locationNodeId: CreationOptional<number | null>;
  declare locationText: CreationOptional<string | null>;
  declare regNo: CreationOptional<string | null>;
  declare regNoDisplay: CreationOptional<string | null>;
  declare vehicleId: CreationOptional<number | null>;
  declare offenderUnitId: CreationOptional<number | null>;
  declare guestAllotmentId: CreationOptional<number | null>;
  declare visitorEntryId: CreationOptional<number | null>;
  declare photoFileIds: number[];
  declare note: CreationOptional<string | null>;
  declare status: ViolationStatus;
  declare duplicateCount: CreationOptional<number>;
  declare ownerNotifiedAt: CreationOptional<Date | null>;
  declare acknowledgedAt: CreationOptional<Date | null>;
  declare escalatedAt: CreationOptional<Date | null>;
  declare resolvedAt: CreationOptional<Date | null>;
  declare resolvedBy: CreationOptional<number | null>;
  declare resolutionNote: CreationOptional<string | null>;
  declare isConfirmed: CreationOptional<boolean | null>;
  declare warningSentAt: CreationOptional<Date | null>;
  declare finePaise: CreationOptional<number | null>;
  declare ruleViolationId: CreationOptional<number | null>;
  declare fineLeviedAt: CreationOptional<Date | null>;
  declare fineLeviedBy: CreationOptional<number | null>;
  declare photosPurgedAt: CreationOptional<Date | null>;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    const str = (n: number) => ({ type: DataTypes.STRING(n), allowNull: true, defaultValue: null });
    ParkingViolation.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        violationNo: { type: DataTypes.STRING(30), allowNull: false },
        violationType: { type: DataTypes.STRING(24), allowNull: false },
        source: { type: DataTypes.STRING(10), allowNull: false },
        reportedByUserId: fkColumn(true),
        reporterUnitId: fkColumn(true),
        slotId: fkColumn(true),
        locationNodeId: fkColumn(true),
        locationText: str(120),
        regNo: str(12),
        regNoDisplay: str(16),
        vehicleId: fkColumn(true),
        offenderUnitId: fkColumn(true),
        guestAllotmentId: fkColumn(true),
        visitorEntryId: fkColumn(true),
        photoFileIds: { type: DataTypes.JSON, allowNull: false },
        note: str(500),
        status: { type: DataTypes.STRING(16), allowNull: false },
        duplicateCount: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: false, defaultValue: 0 },
        ownerNotifiedAt: dateColumn(),
        acknowledgedAt: dateColumn(),
        escalatedAt: dateColumn(),
        resolvedAt: dateColumn(),
        resolvedBy: fkColumn(true),
        resolutionNote: str(300),
        isConfirmed: { type: DataTypes.BOOLEAN, allowNull: true, defaultValue: null },
        warningSentAt: dateColumn(),
        finePaise: { type: DataTypes.BIGINT, allowNull: true, defaultValue: null },
        ruleViolationId: fkColumn(true),
        fineLeviedAt: dateColumn(),
        fineLeviedBy: fkColumn(true),
        photosPurgedAt: dateColumn(),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'parking_violations' },
    );
  }
}
