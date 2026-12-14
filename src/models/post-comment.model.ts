import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { dateColumn, fkColumn, idColumn, timestampColumns } from './_columns';
import type { ContentStatus, FilterFlag, StatusReason } from '../modules/community/community.constants';

/** Module 26 section 7.4: a comment or a reply (one level). Paranoid; no `version` (not editable; status changes lock the row). */
export class PostComment extends Model<InferAttributes<PostComment>, InferCreationAttributes<PostComment>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare postId: number;
  declare parentCommentId: CreationOptional<number | null>;
  declare authorUserId: number;
  declare authorUnitId: number;
  declare body: string;
  declare filterFlags: CreationOptional<FilterFlag[]>;
  declare status: ContentStatus;
  declare statusReason: CreationOptional<Extract<
    StatusReason,
    'REPORTS' | 'MODERATOR' | 'SOCIETY_WORD'
  > | null>;
  declare moderatedBy: CreationOptional<number | null>;
  declare moderatedAt: CreationOptional<Date | null>;
  declare moderationNote: CreationOptional<string | null>;
  declare replyCount: CreationOptional<number>;
  declare reactionCount: CreationOptional<number>;
  declare openReportCount: CreationOptional<number>;
  declare createdBy: CreationOptional<number | null>;
  declare updatedBy: CreationOptional<number | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
  declare deletedAt: CreationOptional<Date | null>;

  static initModel(sequelize: Sequelize): void {
    const u = () => ({ type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 });
    PostComment.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        postId: fkColumn(false),
        parentCommentId: fkColumn(true),
        authorUserId: fkColumn(false),
        authorUnitId: fkColumn(false),
        body: { type: DataTypes.STRING(1000), allowNull: false },
        filterFlags: { type: DataTypes.JSON, allowNull: false, defaultValue: () => [] },
        status: { type: DataTypes.STRING(14), allowNull: false },
        statusReason: { type: DataTypes.STRING(14), allowNull: true, defaultValue: null },
        moderatedBy: fkColumn(true),
        moderatedAt: dateColumn(),
        moderationNote: { type: DataTypes.STRING(300), allowNull: true, defaultValue: null },
        replyCount: u(),
        reactionCount: u(),
        openReportCount: u(),
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
        deletedAt: dateColumn(),
      },
      { sequelize, tableName: 'post_comments', paranoid: true },
    );
  }
}
