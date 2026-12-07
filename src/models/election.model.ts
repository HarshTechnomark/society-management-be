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
  CandidateRules,
  CountBasis,
  ElectionStatus,
  IntegrityStatus,
  SeatCategory,
  VoterRules,
} from '../modules/governance/governance.constants';

/** Module 22 section 7.8: a managing committee election. Paranoid (drafts), versioned; the generated `activeKey` is not mapped. */
export class Election extends Model<InferAttributes<Election>, InferCreationAttributes<Election>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare title: string;
  declare description: CreationOptional<string | null>;
  declare status: CreationOptional<ElectionStatus>;
  declare totalSeats: number;
  declare seatCategories: SeatCategory[];
  declare returningOfficerUserId: number;
  declare voterRules: VoterRules;
  declare candidateRules: CandidateRules;
  declare voteBasis: CreationOptional<CountBasis>;
  declare proxyAllowed: CreationOptional<boolean>;
  declare termStartDate: CreationOptional<string | null>;
  declare termEndDate: CreationOptional<string | null>;
  declare announcedAt: CreationOptional<Date | null>;
  declare nominationsOpenAt: Date;
  declare nominationsCloseAt: Date;
  declare scrutinyEndsAt: Date;
  declare withdrawalDeadlineAt: Date;
  declare pollingOpensAt: Date;
  declare pollingClosesAt: Date;
  declare rollFrozenAt: CreationOptional<Date | null>;
  declare rollHash: CreationOptional<string | null>;
  declare eligibleCount: CreationOptional<number>;
  declare ballotsCast: CreationOptional<number>;
  declare blankBallots: CreationOptional<number>;
  declare isUnopposed: CreationOptional<boolean>;
  declare countFinalisedAt: CreationOptional<Date | null>;
  declare finalTally: CreationOptional<Record<string, unknown> | null>;
  declare resultHash: CreationOptional<string | null>;
  declare tieBreakJson: CreationOptional<Record<string, unknown>[] | null>;
  declare resultSummary: CreationOptional<Record<string, unknown> | null>;
  declare resultsDeclaredAt: CreationOptional<Date | null>;
  declare committeeTermId: CreationOptional<number | null>;
  declare noticeId: CreationOptional<number | null>;
  declare cancelReason: CreationOptional<string | null>;
  declare cancelledAt: CreationOptional<Date | null>;
  declare integrityStatus: CreationOptional<IntegrityStatus>;
  declare integrityCheckedAt: CreationOptional<Date | null>;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
  declare deletedAt: CreationOptional<Date | null>;

  static initModel(sequelize: Sequelize): void {
    const json = () => ({ type: DataTypes.JSON, allowNull: true, defaultValue: null });
    const u = (def = 0) => ({ type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: def });
    const day = () => ({ type: DataTypes.DATEONLY, allowNull: true, defaultValue: null });
    Election.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        title: { type: DataTypes.STRING(200), allowNull: false },
        description: { type: DataTypes.STRING(2000), allowNull: true, defaultValue: null },
        status: { type: DataTypes.STRING(18), allowNull: false, defaultValue: 'DRAFT' },
        totalSeats: { type: DataTypes.TINYINT.UNSIGNED, allowNull: false },
        seatCategories: { type: DataTypes.JSON, allowNull: false },
        returningOfficerUserId: fkColumn(false),
        voterRules: { type: DataTypes.JSON, allowNull: false },
        candidateRules: { type: DataTypes.JSON, allowNull: false },
        voteBasis: { type: DataTypes.STRING(6), allowNull: false, defaultValue: 'UNIT' },
        proxyAllowed: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        termStartDate: day(),
        termEndDate: day(),
        announcedAt: dateColumn(),
        nominationsOpenAt: dateColumn(false),
        nominationsCloseAt: dateColumn(false),
        scrutinyEndsAt: dateColumn(false),
        withdrawalDeadlineAt: dateColumn(false),
        pollingOpensAt: dateColumn(false),
        pollingClosesAt: dateColumn(false),
        rollFrozenAt: dateColumn(),
        rollHash: { type: DataTypes.CHAR(64), allowNull: true, defaultValue: null },
        eligibleCount: u(),
        ballotsCast: u(),
        blankBallots: u(),
        isUnopposed: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        countFinalisedAt: dateColumn(),
        finalTally: json(),
        resultHash: { type: DataTypes.CHAR(64), allowNull: true, defaultValue: null },
        tieBreakJson: json(),
        resultSummary: json(),
        resultsDeclaredAt: dateColumn(),
        committeeTermId: fkColumn(true),
        noticeId: fkColumn(true),
        cancelReason: { type: DataTypes.STRING(300), allowNull: true, defaultValue: null },
        cancelledAt: dateColumn(),
        integrityStatus: { type: DataTypes.STRING(9), allowNull: false, defaultValue: 'UNCHECKED' },
        integrityCheckedAt: dateColumn(),
        version: u(1),
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
        deletedAt: dateColumn(),
      },
      { sequelize, tableName: 'elections', paranoid: true },
    );
  }
}
