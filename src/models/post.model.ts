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
  ContentStatus,
  FilterFlag,
  PostCategory,
  PostKind,
  StatusReason,
} from '../modules/community/community.constants';

/** Module 26 section 7.3: a feed, group or event-gallery post. Paranoid, versioned. `body` is stored already filtered and masked. */
export class Post extends Model<InferAttributes<Post>, InferCreationAttributes<Post>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare groupId: CreationOptional<number | null>;
  declare eventId: CreationOptional<number | null>;
  declare kind: CreationOptional<PostKind>;
  declare category: CreationOptional<PostCategory>;
  declare authorUserId: number;
  declare authorUnitId: number;
  declare body: CreationOptional<string>;
  declare photoFileIds: CreationOptional<number[]>;
  declare filterFlags: CreationOptional<FilterFlag[]>;
  declare status: ContentStatus;
  declare statusReason: CreationOptional<StatusReason | null>;
  declare moderatedBy: CreationOptional<number | null>;
  declare moderatedAt: CreationOptional<Date | null>;
  declare moderationNote: CreationOptional<string | null>;
  declare isPinned: CreationOptional<boolean>;
  declare pinnedAt: CreationOptional<Date | null>;
  declare pinnedBy: CreationOptional<number | null>;
  declare commentsLocked: CreationOptional<boolean>;
  declare notifyOnComments: CreationOptional<boolean>;
  declare commentCount: CreationOptional<number>;
  declare reactionCount: CreationOptional<number>;
  declare openReportCount: CreationOptional<number>;
  declare publishedAt: CreationOptional<Date | null>;
  declare editedAt: CreationOptional<Date | null>;
  declare version: CreationOptional<number>;
  declare createdBy: CreationOptional<number | null>;
  declare updatedBy: CreationOptional<number | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
  declare deletedAt: CreationOptional<Date | null>;

  static initModel(sequelize: Sequelize): void {
    const u = (def = 0) => ({ type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: def });
    const b = (def: boolean) => ({ type: DataTypes.BOOLEAN, allowNull: false, defaultValue: def });
    Post.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        groupId: fkColumn(true),
        eventId: fkColumn(true),
        kind: { type: DataTypes.STRING(11), allowNull: false, defaultValue: 'POST' },
        category: { type: DataTypes.STRING(14), allowNull: false, defaultValue: 'GENERAL' },
        authorUserId: fkColumn(false),
        authorUnitId: fkColumn(false),
        body: { type: DataTypes.STRING(2000), allowNull: false, defaultValue: '' },
        photoFileIds: { type: DataTypes.JSON, allowNull: false, defaultValue: () => [] },
        filterFlags: { type: DataTypes.JSON, allowNull: false, defaultValue: () => [] },
        status: { type: DataTypes.STRING(14), allowNull: false },
        statusReason: { type: DataTypes.STRING(14), allowNull: true, defaultValue: null },
        moderatedBy: fkColumn(true),
        moderatedAt: dateColumn(),
        moderationNote: { type: DataTypes.STRING(300), allowNull: true, defaultValue: null },
        isPinned: b(false),
        pinnedAt: dateColumn(),
        pinnedBy: fkColumn(true),
        commentsLocked: b(false),
        notifyOnComments: b(true),
        commentCount: u(),
        reactionCount: u(),
        openReportCount: u(),
        publishedAt: dateColumn(),
        editedAt: dateColumn(),
        version: u(1),
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
        deletedAt: dateColumn(),
      },
      { sequelize, tableName: 'posts', paranoid: true },
    );
  }
}
