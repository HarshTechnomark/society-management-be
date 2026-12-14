import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { dateColumn, fkColumn, idColumn, timestampColumns } from './_columns';
import type { GroupCategory, GroupStatus, JoinPolicy } from '../modules/community/community.constants';

/**
 * Module 26 section 7.1: an interest group. Paranoid (purge-safe admin tools only), versioned. The generated `activeNameKey` is not mapped.
 * The table name `groups` is a MySQL reserved word: quote it in raw SQL.
 */
export class Group extends Model<InferAttributes<Group>, InferCreationAttributes<Group>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare name: string;
  declare description: CreationOptional<string>;
  declare category: CreationOptional<GroupCategory>;
  declare joinPolicy: CreationOptional<JoinPolicy>;
  declare status: GroupStatus;
  declare memberCount: CreationOptional<number>;
  declare reviewNote: CreationOptional<string | null>;
  declare reviewedBy: CreationOptional<number | null>;
  declare reviewedAt: CreationOptional<Date | null>;
  declare archivedAt: CreationOptional<Date | null>;
  declare archivedBy: CreationOptional<number | null>;
  declare version: CreationOptional<number>;
  declare createdBy: CreationOptional<number | null>;
  declare updatedBy: CreationOptional<number | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
  declare deletedAt: CreationOptional<Date | null>;

  static initModel(sequelize: Sequelize): void {
    Group.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        name: { type: DataTypes.STRING(60), allowNull: false },
        description: { type: DataTypes.STRING(500), allowNull: false, defaultValue: '' },
        category: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'OTHER' },
        joinPolicy: { type: DataTypes.STRING(6), allowNull: false, defaultValue: 'OPEN' },
        status: { type: DataTypes.STRING(14), allowNull: false },
        memberCount: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
        reviewNote: { type: DataTypes.STRING(300), allowNull: true, defaultValue: null },
        reviewedBy: fkColumn(true),
        reviewedAt: dateColumn(),
        archivedAt: dateColumn(),
        archivedBy: fkColumn(true),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
        deletedAt: dateColumn(),
      },
      { sequelize, tableName: 'groups', paranoid: true },
    );
  }
}
