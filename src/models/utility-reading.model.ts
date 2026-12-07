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
  ReadingFlag,
  ReadingSource,
  ReadingStatus,
  ReadingType,
} from '../modules/vendors/vendors.constants';

/**
 * Module 21 section 7.10: a meter reading. Versioned (RECORDED rows can be edited); only RECORDED rows are hard-deleted (BR-21-67).
 * The generated `readingDateKey` is not mapped.
 */
export class UtilityReading extends Model<
  InferAttributes<UtilityReading>,
  InferCreationAttributes<UtilityReading>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare meterId: number;
  declare readingDate: string;
  declare readAt: Date;
  declare readingMilli: number;
  declare consumptionMilli: CreationOptional<number>;
  declare previousReadingId: CreationOptional<number | null>;
  declare readingType: CreationOptional<ReadingType>;
  declare source: CreationOptional<ReadingSource>;
  declare photoFileId: CreationOptional<number | null>;
  declare flag: CreationOptional<ReadingFlag>;
  declare status: CreationOptional<ReadingStatus>;
  declare note: CreationOptional<string | null>;
  declare resetReason: CreationOptional<string | null>;
  declare statusReason: CreationOptional<string | null>;
  declare approvedBy: CreationOptional<number | null>;
  declare approvedAt: CreationOptional<Date | null>;
  declare billedAt: CreationOptional<Date | null>;
  declare billedRef: CreationOptional<string | null>;
  declare workOrderId: CreationOptional<number | null>;
  declare importRef: CreationOptional<string | null>;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    const str = (n: number) => ({ type: DataTypes.STRING(n), allowNull: true, defaultValue: null });
    UtilityReading.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        meterId: fkColumn(false),
        readingDate: { type: DataTypes.DATEONLY, allowNull: false },
        readAt: { type: DataTypes.DATE(3), allowNull: false },
        readingMilli: { type: DataTypes.BIGINT, allowNull: false },
        consumptionMilli: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
        previousReadingId: fkColumn(true),
        readingType: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'NORMAL' },
        source: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'MANUAL' },
        photoFileId: fkColumn(true),
        flag: { type: DataTypes.STRING(6), allowNull: false, defaultValue: 'NONE' },
        status: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'RECORDED' },
        note: str(300),
        resetReason: str(300),
        statusReason: str(300),
        approvedBy: fkColumn(true),
        approvedAt: dateColumn(),
        billedAt: dateColumn(),
        billedRef: str(40),
        workOrderId: fkColumn(true),
        importRef: { type: DataTypes.CHAR(36), allowNull: true, defaultValue: null },
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'utility_readings' },
    );
  }
}
