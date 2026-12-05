import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { dateColumn, fkColumn, idColumn, timestampColumns } from './_columns';
import type { ShiftSource, ShiftStatus } from '../modules/staff/staff.constants';

/**
 * Module 20 section 7.2: one duty of a staff member. Not paranoid (CANCELLED, never deleted). `dutyDate` is the society-local start date,
 * `startTime` / `endTime` `HH:mm:ss` (end ≤ start = next day), `startAt` / `endAt` the UTC instants (BR-20-38).
 */
export class StaffShift extends Model<InferAttributes<StaffShift>, InferCreationAttributes<StaffShift>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare staffId: number;
  declare dutyDate: string;
  declare shiftName: string;
  declare startTime: string;
  declare endTime: string;
  declare startAt: Date;
  declare endAt: Date;
  declare locationNodeId: CreationOptional<number | null>;
  declare postLabel: CreationOptional<string | null>;
  declare status: CreationOptional<ShiftStatus>;
  declare source: CreationOptional<ShiftSource>;
  declare leaveId: CreationOptional<number | null>;
  declare publishedAt: CreationOptional<Date | null>;
  declare cancelReason: CreationOptional<string | null>;
  declare note: CreationOptional<string | null>;
  declare absentAlertedAt: CreationOptional<Date | null>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare version: CreationOptional<number>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    const str = (n: number) => ({ type: DataTypes.STRING(n), allowNull: true, defaultValue: null });
    StaffShift.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        staffId: fkColumn(false),
        dutyDate: { type: DataTypes.DATEONLY, allowNull: false },
        shiftName: { type: DataTypes.STRING(40), allowNull: false },
        startTime: { type: DataTypes.TIME, allowNull: false },
        endTime: { type: DataTypes.TIME, allowNull: false },
        startAt: dateColumn(false),
        endAt: dateColumn(false),
        locationNodeId: fkColumn(true),
        postLabel: str(60),
        status: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'DRAFT' },
        source: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'MANUAL' },
        leaveId: fkColumn(true),
        publishedAt: dateColumn(),
        cancelReason: str(200),
        note: str(200),
        absentAlertedAt: dateColumn(),
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        ...timestampColumns,
      },
      { sequelize, tableName: 'staff_shifts' },
    );
  }
}
