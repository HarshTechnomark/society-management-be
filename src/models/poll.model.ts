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
  ChoiceType,
  CountBasis,
  IntegrityStatus,
  PassRule,
  PollAudience,
  PollKind,
  PollOutcome,
  PollStatus,
  ResultVisibility,
} from '../modules/governance/governance.constants';

/** Module 22 section 7.5: a poll (informal or formal). Paranoid (drafts), versioned; the generated `attachedKey` is not mapped. */
export class Poll extends Model<InferAttributes<Poll>, InferCreationAttributes<Poll>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare title: string;
  declare description: CreationOptional<string | null>;
  declare pollKind: CreationOptional<PollKind>;
  declare choiceType: CreationOptional<ChoiceType>;
  declare minChoices: CreationOptional<number>;
  declare maxChoices: CreationOptional<number>;
  declare audience: PollAudience;
  declare buildingIds: CreationOptional<number[] | null>;
  declare voteBasis: CreationOptional<CountBasis>;
  declare isAnonymous: CreationOptional<boolean>;
  declare allowVoteChange: CreationOptional<boolean>;
  declare resultVisibility: CreationOptional<ResultVisibility>;
  declare resultsPublishedAt: CreationOptional<Date | null>;
  declare eligibilityRules: CreationOptional<{ duesCleared: boolean; maxDuesPaise: number } | null>;
  declare passRule: CreationOptional<PassRule>;
  declare minParticipationBp: CreationOptional<number | null>;
  declare proxyAllowed: CreationOptional<boolean>;
  declare meetingId: CreationOptional<number | null>;
  declare agendaItemId: CreationOptional<number | null>;
  declare status: CreationOptional<PollStatus>;
  declare opensAt: CreationOptional<Date | null>;
  declare closesAt: CreationOptional<Date | null>;
  declare openedAt: CreationOptional<Date | null>;
  declare closedAt: CreationOptional<Date | null>;
  declare cancelledAt: CreationOptional<Date | null>;
  declare cancelReason: CreationOptional<string | null>;
  declare eligibleCount: CreationOptional<number>;
  declare ballotsCast: CreationOptional<number>;
  declare rollFrozenAt: CreationOptional<Date | null>;
  declare rollHash: CreationOptional<string | null>;
  declare finalTally: CreationOptional<Record<string, unknown> | null>;
  declare outcome: CreationOptional<PollOutcome | null>;
  declare resultHash: CreationOptional<string | null>;
  declare fewBallots: CreationOptional<boolean>;
  declare integrityStatus: CreationOptional<IntegrityStatus>;
  declare integrityCheckedAt: CreationOptional<Date | null>;
  declare closingReminderSentAt: CreationOptional<Date | null>;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
  declare deletedAt: CreationOptional<Date | null>;

  static initModel(sequelize: Sequelize): void {
    const s = (n: number, def: string) => ({
      type: DataTypes.STRING(n),
      allowNull: false,
      defaultValue: def,
    });
    const b = () => ({ type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false });
    const json = () => ({ type: DataTypes.JSON, allowNull: true, defaultValue: null });
    const u = (def = 0) => ({ type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: def });
    Poll.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        title: { type: DataTypes.STRING(200), allowNull: false },
        description: { type: DataTypes.STRING(2000), allowNull: true, defaultValue: null },
        pollKind: s(8, 'INFORMAL'),
        choiceType: s(8, 'SINGLE'),
        minChoices: { type: DataTypes.TINYINT.UNSIGNED, allowNull: false, defaultValue: 1 },
        maxChoices: { type: DataTypes.TINYINT.UNSIGNED, allowNull: false, defaultValue: 1 },
        audience: { type: DataTypes.STRING(10), allowNull: false },
        buildingIds: json(),
        voteBasis: s(6, 'UNIT'),
        isAnonymous: b(),
        allowVoteChange: b(),
        resultVisibility: s(11, 'AFTER_CLOSE'),
        resultsPublishedAt: dateColumn(),
        eligibilityRules: json(),
        passRule: s(15, 'NONE'),
        minParticipationBp: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: true, defaultValue: null },
        proxyAllowed: b(),
        meetingId: fkColumn(true),
        agendaItemId: fkColumn(true),
        status: s(14, 'DRAFT'),
        opensAt: dateColumn(),
        closesAt: dateColumn(),
        openedAt: dateColumn(),
        closedAt: dateColumn(),
        cancelledAt: dateColumn(),
        cancelReason: { type: DataTypes.STRING(300), allowNull: true, defaultValue: null },
        eligibleCount: u(),
        ballotsCast: u(),
        rollFrozenAt: dateColumn(),
        rollHash: { type: DataTypes.CHAR(64), allowNull: true, defaultValue: null },
        finalTally: json(),
        outcome: { type: DataTypes.STRING(8), allowNull: true, defaultValue: null },
        resultHash: { type: DataTypes.CHAR(64), allowNull: true, defaultValue: null },
        fewBallots: b(),
        integrityStatus: s(9, 'UNCHECKED'),
        integrityCheckedAt: dateColumn(),
        closingReminderSentAt: dateColumn(),
        version: u(1),
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
        deletedAt: dateColumn(),
      },
      { sequelize, tableName: 'polls', paranoid: true },
    );
  }
}
