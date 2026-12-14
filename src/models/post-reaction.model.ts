import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { fkColumn, idColumn, timestampColumns } from './_columns';
import type { Reaction } from '../modules/community/community.constants';

/** `P<postId>` or `C<commentId>`: the spec's generated `targetKey`, kept equal by `ck_reactions_key`. */
export const reactionTargetKey = (
  postId: number | null | undefined,
  commentId: number | null | undefined,
): string => (commentId ? `C${Number(commentId)}` : `P${Number(postId)}`);

/**
 * Module 26 section 7.5: one user's reaction on a post or a comment. Hard deleted on removal. `targetKey` is filled here (README D2):
 * pass `postId` xor `commentId` and never set `targetKey` by hand. Upserts use the unique `(targetKey, userId)`.
 */
export class PostReaction extends Model<
  InferAttributes<PostReaction>,
  InferCreationAttributes<PostReaction>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare postId: CreationOptional<number | null>;
  declare commentId: CreationOptional<number | null>;
  declare targetKey: CreationOptional<string>;
  declare userId: number;
  declare reaction: Reaction;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    PostReaction.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        postId: fkColumn(true),
        commentId: fkColumn(true),
        targetKey: { type: DataTypes.STRING(22), allowNull: false },
        userId: fkColumn(false),
        reaction: { type: DataTypes.STRING(9), allowNull: false },
        ...timestampColumns,
      },
      {
        sequelize,
        tableName: 'post_reactions',
        hooks: {
          beforeValidate: r => {
            r.targetKey = reactionTargetKey(r.postId, r.commentId);
          },
          beforeBulkCreate: rows => {
            for (const r of rows) r.targetKey = reactionTargetKey(r.postId, r.commentId);
          },
        },
      },
    );
  }
}
