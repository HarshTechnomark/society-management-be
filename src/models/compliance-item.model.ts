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
  ComplianceCategory,
  ComplianceItemStatus,
  ComplianceItemType,
  Recurrence,
} from '../modules/documents/documents.constants';

/** Module 23 section 7.7: a compliance obligation (template, custom or source module). Paranoid. Versioned. */
export class ComplianceItem extends Model<
  InferAttributes<ComplianceItem>,
  InferCreationAttributes<ComplianceItem>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare templateKey: CreationOptional<string | null>;
  declare title: string;
  declare category: ComplianceCategory;
  declare itemType: ComplianceItemType;
  declare recurrence: Recurrence;
  declare anchorDate: CreationOptional<string | null>;
  declare relativeMonths: CreationOptional<number | null>;
  declare relativeDays: CreationOptional<number | null>;
  declare leadDays: CreationOptional<number>;
  declare reminderDays: number[];
  declare evidenceRequired: CreationOptional<boolean>;
  declare ownerUserId: CreationOptional<number | null>;
  declare backupUserId: CreationOptional<number | null>;
  declare guidance: CreationOptional<string | null>;
  declare verifyLocally: CreationOptional<boolean>;
  declare sourceModule: CreationOptional<string | null>;
  declare sourceType: CreationOptional<string | null>;
  declare sourceId: CreationOptional<number | null>;
  declare sourceReference: CreationOptional<string | null>;
  declare status: CreationOptional<ComplianceItemStatus>;
  declare closedAt: CreationOptional<Date | null>;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
  declare deletedAt: CreationOptional<Date | null>;

  static initModel(sequelize: Sequelize): void {
    const opt = (n: number) => ({ type: DataTypes.STRING(n), allowNull: true, defaultValue: null });
    const day = () => ({ type: DataTypes.DATEONLY, allowNull: true, defaultValue: null });
    ComplianceItem.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        templateKey: opt(40),
        title: { type: DataTypes.STRING(150), allowNull: false },
        category: { type: DataTypes.STRING(12), allowNull: false },
        itemType: { type: DataTypes.STRING(30), allowNull: false },
        recurrence: { type: DataTypes.STRING(16), allowNull: false },
        anchorDate: day(),
        relativeMonths: { type: DataTypes.TINYINT.UNSIGNED, allowNull: true, defaultValue: null },
        relativeDays: { type: DataTypes.SMALLINT, allowNull: true, defaultValue: null },
        leadDays: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: false, defaultValue: 30 },
        reminderDays: { type: DataTypes.JSON, allowNull: false },
        evidenceRequired: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
        ownerUserId: fkColumn(true),
        backupUserId: fkColumn(true),
        guidance: opt(500),
        verifyLocally: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
        sourceModule: opt(40),
        sourceType: opt(40),
        sourceId: fkColumn(true),
        sourceReference: opt(60),
        status: { type: DataTypes.STRING(8), allowNull: false, defaultValue: 'ACTIVE' },
        closedAt: dateColumn(),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
        deletedAt: dateColumn(),
      },
      { sequelize, tableName: 'compliance_items', paranoid: true },
    );
  }
}
