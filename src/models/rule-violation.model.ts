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
  AppealOutcome,
  ViolationDecision,
  ViolationSource,
  ViolationStatus,
} from '../modules/documents/documents.constants';

/** Module 23 section 7.11: a violation of a rule version by a flat (notice, hearing, decision, fine, appeal, waiver). Never deleted. Versioned. `reportedByUserId` never leaves staff views (BR-23-60). */
export class RuleViolation extends Model<
  InferAttributes<RuleViolation>,
  InferCreationAttributes<RuleViolation>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare unitId: number;
  declare offenderResidentId: CreationOptional<number | null>;
  declare ruleId: number;
  declare ruleKey: string;
  declare ruleVersionNo: number;
  declare source: CreationOptional<ViolationSource>;
  declare refType: CreationOptional<string | null>;
  declare refId: CreationOptional<number | null>;
  declare status: CreationOptional<ViolationStatus>;
  declare occurredOn: string;
  declare description: string;
  declare location: CreationOptional<string | null>;
  declare reportedByUserId: CreationOptional<number | null>;
  declare reportedAt: Date;
  declare noticeIssuedAt: CreationOptional<Date | null>;
  declare noticeMessage: CreationOptional<string | null>;
  declare responseDueOn: CreationOptional<string | null>;
  declare responseText: CreationOptional<string | null>;
  declare respondedAt: CreationOptional<Date | null>;
  declare hearingAt: CreationOptional<Date | null>;
  declare hearingVenue: CreationOptional<string | null>;
  declare offenceNo: CreationOptional<number | null>;
  declare isRepeatOffender: CreationOptional<boolean>;
  declare decision: CreationOptional<ViolationDecision | null>;
  declare decidedOn: CreationOptional<string | null>;
  declare decidedBy: CreationOptional<number | null>;
  declare decisionNote: CreationOptional<string | null>;
  declare baseFinePaise: CreationOptional<number>;
  declare multiplierPercent: CreationOptional<number>;
  declare finePaise: CreationOptional<number>;
  declare waivedPaise: CreationOptional<number>;
  declare waivedPercent: CreationOptional<string>;
  declare invoiceId: CreationOptional<number | null>;
  declare invoiceNo: CreationOptional<string | null>;
  declare fineDueOn: CreationOptional<string | null>;
  declare appealUntil: CreationOptional<string | null>;
  declare appealFiledAt: CreationOptional<Date | null>;
  declare appealText: CreationOptional<string | null>;
  declare appealOutcome: CreationOptional<AppealOutcome | null>;
  declare appealDecidedBy: CreationOptional<number | null>;
  declare appealDecidedAt: CreationOptional<Date | null>;
  declare closedAt: CreationOptional<Date | null>;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    const opt = (n: number) => ({ type: DataTypes.STRING(n), allowNull: true, defaultValue: null });
    const day = () => ({ type: DataTypes.DATEONLY, allowNull: true, defaultValue: null });
    RuleViolation.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        unitId: fkColumn(false),
        offenderResidentId: fkColumn(true),
        ruleId: fkColumn(false),
        ruleKey: { type: DataTypes.STRING(40), allowNull: false },
        ruleVersionNo: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
        source: { type: DataTypes.STRING(8), allowNull: false, defaultValue: 'ADMIN' },
        refType: opt(40),
        refId: fkColumn(true),
        status: { type: DataTypes.STRING(18), allowNull: false, defaultValue: 'REPORTED' },
        occurredOn: { type: DataTypes.DATEONLY, allowNull: false },
        description: { type: DataTypes.STRING(1000), allowNull: false },
        location: opt(150),
        reportedByUserId: fkColumn(true),
        reportedAt: dateColumn(false),
        noticeIssuedAt: dateColumn(),
        noticeMessage: opt(2000),
        responseDueOn: day(),
        responseText: opt(2000),
        respondedAt: dateColumn(),
        hearingAt: dateColumn(),
        hearingVenue: opt(150),
        offenceNo: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: true, defaultValue: null },
        isRepeatOffender: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        decision: opt(8),
        decidedOn: day(),
        decidedBy: fkColumn(true),
        decisionNote: opt(1000),
        baseFinePaise: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
        multiplierPercent: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: false, defaultValue: 100 },
        finePaise: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
        waivedPaise: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
        waivedPercent: { type: DataTypes.DECIMAL(9, 4), allowNull: false, defaultValue: '0.0000' },
        invoiceId: fkColumn(true),
        invoiceNo: opt(30),
        fineDueOn: day(),
        appealUntil: day(),
        appealFiledAt: dateColumn(),
        appealText: opt(2000),
        appealOutcome: opt(8),
        appealDecidedBy: fkColumn(true),
        appealDecidedAt: dateColumn(),
        closedAt: dateColumn(),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'rule_violations' },
    );
  }
}
