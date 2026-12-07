import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { fkColumn, idColumn, timestampColumns } from './_columns';

/**
 * Module 22 section 7.6: an option of a poll. `voteCount` is the ballot content (BR-22-74): change it ONLY with the raw counter UPDATE of the
 * casting transaction (BR-22-75 step 7), never with `save()`. No version, createdBy or updatedBy.
 */
export class PollOption extends Model<InferAttributes<PollOption>, InferCreationAttributes<PollOption>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare pollId: number;
  declare seq: number;
  declare label: string;
  declare labelKey: string;
  declare isAbstain: CreationOptional<boolean>;
  declare isPassOption: CreationOptional<boolean>;
  declare voteCount: CreationOptional<number>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    PollOption.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        pollId: fkColumn(false),
        seq: { type: DataTypes.TINYINT.UNSIGNED, allowNull: false },
        label: { type: DataTypes.STRING(200), allowNull: false },
        labelKey: { type: DataTypes.STRING(200), allowNull: false },
        isAbstain: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        isPassOption: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        voteCount: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
        ...timestampColumns,
      },
      { sequelize, tableName: 'poll_options' },
    );
  }
}
