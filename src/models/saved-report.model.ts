import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { dateColumn, fkColumn, idColumn, timestampColumns } from './_columns';
import type { SortDir, Visibility } from '../modules/reports/reports.constants';

/** Module 24 section 7.1: a saved report setup (PRIVATE or SHARED with roles). Not paranoid (deleted for real). Versioned. */
export class SavedReport extends Model<InferAttributes<SavedReport>, InferCreationAttributes<SavedReport>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare ownerUserId: number;
  declare name: string;
  declare reportKey: string;
  declare reportVersion: number;
  declare paramsJson: Record<string, unknown>;
  declare columnsJson: CreationOptional<string[] | null>;
  declare sortBy: CreationOptional<string | null>;
  declare sortDir: CreationOptional<SortDir>;
  declare visibility: CreationOptional<Visibility>;
  declare sharedRoleKeysJson: CreationOptional<string[] | null>;
  declare lastRunAt: CreationOptional<Date | null>;
  declare version: CreationOptional<number>;
  declare createdBy: CreationOptional<number | null>;
  declare updatedBy: CreationOptional<number | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    SavedReport.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        ownerUserId: fkColumn(false),
        name: { type: DataTypes.STRING(80), allowNull: false },
        reportKey: { type: DataTypes.STRING(60), allowNull: false },
        reportVersion: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: false },
        paramsJson: { type: DataTypes.JSON, allowNull: false },
        columnsJson: { type: DataTypes.JSON, allowNull: true, defaultValue: null },
        sortBy: { type: DataTypes.STRING(40), allowNull: true, defaultValue: null },
        sortDir: { type: DataTypes.STRING(4), allowNull: false, defaultValue: 'DESC' },
        visibility: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'PRIVATE' },
        sharedRoleKeysJson: { type: DataTypes.JSON, allowNull: true, defaultValue: null },
        lastRunAt: dateColumn(),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'saved_reports' },
    );
  }
}
