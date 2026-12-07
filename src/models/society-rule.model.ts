import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { dateColumn, fkColumn, idColumn, timestampColumns } from './_columns';
import type { EscalationStep, RuleCategory, RuleStatus } from '../modules/documents/documents.constants';

/** Module 23 section 7.10: one version of a house rule (drafts are hard-deleted, published versions never). Generated keys are not attributes. Versioned. */
export class SocietyRule extends Model<InferAttributes<SocietyRule>, InferCreationAttributes<SocietyRule>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare ruleKey: string;
  declare versionNo: CreationOptional<number>;
  declare title: string;
  declare category: RuleCategory;
  declare body: string;
  declare status: CreationOptional<RuleStatus>;
  declare effectiveFrom: CreationOptional<string | null>;
  declare publishedAt: CreationOptional<Date | null>;
  declare publishedBy: CreationOptional<number | null>;
  declare retiredAt: CreationOptional<Date | null>;
  declare retireReason: CreationOptional<string | null>;
  declare isFineable: CreationOptional<boolean>;
  declare defaultFinePaise: CreationOptional<number>;
  declare maxFinePaise: CreationOptional<number>;
  declare firstOffenceWarning: CreationOptional<boolean>;
  declare escalation: CreationOptional<EscalationStep[] | null>;
  declare requiresAck: CreationOptional<boolean>;
  declare ackNoticeId: CreationOptional<number | null>;
  declare bylawRef: CreationOptional<string | null>;
  declare resolutionRef: CreationOptional<string | null>;
  declare isSystem: CreationOptional<boolean>;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    const opt = (n: number) => ({ type: DataTypes.STRING(n), allowNull: true, defaultValue: null });
    const day = () => ({ type: DataTypes.DATEONLY, allowNull: true, defaultValue: null });
    SocietyRule.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        ruleKey: { type: DataTypes.STRING(40), allowNull: false },
        versionNo: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        title: { type: DataTypes.STRING(150), allowNull: false },
        category: { type: DataTypes.STRING(14), allowNull: false },
        body: { type: DataTypes.TEXT, allowNull: false },
        status: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'DRAFT' },
        effectiveFrom: day(),
        publishedAt: dateColumn(),
        publishedBy: fkColumn(true),
        retiredAt: dateColumn(),
        retireReason: opt(300),
        isFineable: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        defaultFinePaise: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
        maxFinePaise: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
        firstOffenceWarning: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        escalation: { type: DataTypes.JSON, allowNull: true, defaultValue: null },
        requiresAck: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        ackNoticeId: fkColumn(true),
        bylawRef: opt(100),
        resolutionRef: opt(100),
        isSystem: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'society_rules' },
    );
  }
}
