import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { dateColumn, fkColumn, idColumn, timestampColumns } from './_columns';
import type { MemberRole, MemberStatus } from '../modules/community/community.constants';

/** Module 26 section 7.9: a user's membership row in a group (one per group and user). Versioned. */
export class GroupMember extends Model<InferAttributes<GroupMember>, InferCreationAttributes<GroupMember>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare groupId: number;
  declare userId: number;
  declare unitId: number;
  declare role: CreationOptional<MemberRole>;
  declare status: MemberStatus;
  declare requestMessage: CreationOptional<string | null>;
  declare decidedBy: CreationOptional<number | null>;
  declare decidedAt: CreationOptional<Date | null>;
  declare joinedAt: CreationOptional<Date | null>;
  declare notifyMuted: CreationOptional<boolean>;
  declare version: CreationOptional<number>;
  declare createdBy: CreationOptional<number | null>;
  declare updatedBy: CreationOptional<number | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    GroupMember.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        groupId: fkColumn(false),
        userId: fkColumn(false),
        unitId: fkColumn(false),
        role: { type: DataTypes.STRING(6), allowNull: false, defaultValue: 'MEMBER' },
        status: { type: DataTypes.STRING(8), allowNull: false },
        requestMessage: { type: DataTypes.STRING(200), allowNull: true, defaultValue: null },
        decidedBy: fkColumn(true),
        decidedAt: dateColumn(),
        joinedAt: dateColumn(),
        notifyMuted: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'group_members' },
    );
  }
}
