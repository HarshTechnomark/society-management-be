import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { dateColumn, fkColumn, idColumn, timestampColumns } from './_columns';

/** Module 17 section 7.1: one profile per person per society, found by `mobileHash`. */
export class Visitor extends Model<InferAttributes<Visitor>, InferCreationAttributes<Visitor>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare mobile: string | null;
  declare mobileHash: string | null;
  declare name: string;
  declare company: string | null;
  declare visitCount: CreationOptional<number>;
  declare firstVisitAt: Date | null;
  declare lastVisitAt: Date | null;
  declare anonymisedAt: Date | null;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    Visitor.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        mobile: { type: DataTypes.CHAR(10), allowNull: true, defaultValue: null },
        mobileHash: { type: DataTypes.CHAR(64), allowNull: true, defaultValue: null },
        name: { type: DataTypes.STRING(120), allowNull: false },
        company: { type: DataTypes.STRING(80), allowNull: true, defaultValue: null },
        visitCount: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
        firstVisitAt: dateColumn(),
        lastVisitAt: dateColumn(),
        anonymisedAt: dateColumn(),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'visitors' },
    );
  }
}
