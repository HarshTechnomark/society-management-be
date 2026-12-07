import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { dateColumn, fkColumn, idColumn, timestampColumns } from './_columns';
import type { CandidateStatus, Consent } from '../modules/governance/governance.constants';

/**
 * Module 22 section 7.10: a nomination. `voteCount` is ballot content (BR-22-74): only the raw +1 UPDATE of the casting transaction changes it.
 * The generated `activeKey` is not mapped. Versioned.
 */
export class ElectionCandidate extends Model<
  InferAttributes<ElectionCandidate>,
  InferCreationAttributes<ElectionCandidate>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare electionId: number;
  declare userId: number;
  declare residentId: CreationOptional<number | null>;
  declare unitId: number;
  declare candidateName: string;
  declare seatCategoryKey: string;
  declare status: CreationOptional<CandidateStatus>;
  declare proposerVoteId: number;
  declare seconderVoteId: number;
  declare proposerConsent: CreationOptional<Consent>;
  declare seconderConsent: CreationOptional<Consent>;
  declare filedBy: CreationOptional<'SELF' | 'ADMIN'>;
  declare formFileId: CreationOptional<number | null>;
  declare manifesto: CreationOptional<string | null>;
  declare photoFileId: CreationOptional<number | null>;
  declare eligibilityCheck: CreationOptional<Record<string, unknown> | null>;
  declare rejectReason: CreationOptional<string | null>;
  declare scrutinisedAt: CreationOptional<Date | null>;
  declare scrutinisedBy: CreationOptional<number | null>;
  declare withdrawnAt: CreationOptional<Date | null>;
  declare voteCount: CreationOptional<number>;
  declare finalRank: CreationOptional<number | null>;
  declare tieFlag: CreationOptional<boolean>;
  declare drawOrder: CreationOptional<number | null>;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    const consent = () => ({ type: DataTypes.STRING(10), allowNull: false, defaultValue: 'PENDING' });
    ElectionCandidate.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        electionId: fkColumn(false),
        userId: fkColumn(false),
        residentId: fkColumn(true),
        unitId: fkColumn(false),
        candidateName: { type: DataTypes.STRING(150), allowNull: false },
        seatCategoryKey: { type: DataTypes.STRING(20), allowNull: false },
        status: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'SUBMITTED' },
        proposerVoteId: fkColumn(false),
        seconderVoteId: fkColumn(false),
        proposerConsent: consent(),
        seconderConsent: consent(),
        filedBy: { type: DataTypes.STRING(5), allowNull: false, defaultValue: 'SELF' },
        formFileId: fkColumn(true),
        manifesto: { type: DataTypes.STRING(2000), allowNull: true, defaultValue: null },
        photoFileId: fkColumn(true),
        eligibilityCheck: { type: DataTypes.JSON, allowNull: true, defaultValue: null },
        rejectReason: { type: DataTypes.STRING(500), allowNull: true, defaultValue: null },
        scrutinisedAt: dateColumn(),
        scrutinisedBy: fkColumn(true),
        withdrawnAt: dateColumn(),
        voteCount: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
        finalRank: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: true, defaultValue: null },
        tieFlag: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        drawOrder: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: true, defaultValue: null },
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'election_candidates' },
    );
  }
}
