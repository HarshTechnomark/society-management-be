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
  CastChannel,
  EligibleAs,
  IneligibleReason,
  ProxyStatus,
  RollState,
} from '../modules/governance/governance.constants';

/**
 * Module 22 section 7.7: one row of a poll's VOTER ROLL (identity and state). `choiceOptionIds` exists only for NAMED polls (BR-22-74,
 * `ck_pvo_anon`); never return it in lists (BR-22-80). Versioned.
 */
export class PollVote extends Model<InferAttributes<PollVote>, InferCreationAttributes<PollVote>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare pollId: number;
  declare voterKey: string;
  declare unitId: CreationOptional<number | null>;
  declare userId: CreationOptional<number | null>;
  declare eligibleAs: CreationOptional<EligibleAs>;
  declare state: CreationOptional<RollState>;
  declare ineligibleReason: CreationOptional<IneligibleReason | null>;
  declare isAnonymous: CreationOptional<boolean>;
  declare castAt: CreationOptional<Date | null>;
  declare castByUserId: CreationOptional<number | null>;
  declare castChannel: CreationOptional<CastChannel | null>;
  declare onBehalfOfVoterId: CreationOptional<number | null>;
  declare choiceOptionIds: CreationOptional<number[] | null>;
  declare proxyStatus: CreationOptional<ProxyStatus>;
  declare proxyHolderVoterId: CreationOptional<number | null>;
  declare proxyFileId: CreationOptional<number | null>;
  declare proxySubmittedAt: CreationOptional<Date | null>;
  declare proxyVerifiedAt: CreationOptional<Date | null>;
  declare proxyVerifiedBy: CreationOptional<number | null>;
  declare proxyRejectReason: CreationOptional<string | null>;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    PollVote.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        pollId: fkColumn(false),
        voterKey: { type: DataTypes.STRING(20), allowNull: false },
        unitId: fkColumn(true),
        userId: fkColumn(true),
        eligibleAs: { type: DataTypes.STRING(9), allowNull: false, defaultValue: 'OWNER' },
        state: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'ELIGIBLE' },
        ineligibleReason: { type: DataTypes.STRING(16), allowNull: true, defaultValue: null },
        isAnonymous: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        castAt: dateColumn(),
        castByUserId: fkColumn(true),
        castChannel: { type: DataTypes.STRING(6), allowNull: true, defaultValue: null },
        onBehalfOfVoterId: fkColumn(true),
        choiceOptionIds: { type: DataTypes.JSON, allowNull: true, defaultValue: null },
        proxyStatus: { type: DataTypes.STRING(22), allowNull: false, defaultValue: 'NONE' },
        proxyHolderVoterId: fkColumn(true),
        proxyFileId: fkColumn(true),
        proxySubmittedAt: dateColumn(),
        proxyVerifiedAt: dateColumn(),
        proxyVerifiedBy: fkColumn(true),
        proxyRejectReason: { type: DataTypes.STRING(300), allowNull: true, defaultValue: null },
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'poll_votes' },
    );
  }
}
