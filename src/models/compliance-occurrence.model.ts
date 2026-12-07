import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { dateColumn, fkColumn, idColumn, timestampColumns } from './_columns';
import type { OccurrenceStatus } from '../modules/documents/documents.constants';

/** Module 23 section 7.9: one due date of a compliance item (history, not paranoid). Versioned. */
export class ComplianceOccurrence extends Model<
  InferAttributes<ComplianceOccurrence>,
  InferCreationAttributes<ComplianceOccurrence>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare itemId: number;
  declare dueDate: string;
  declare periodLabel: string;
  declare status: CreationOptional<OccurrenceStatus>;
  declare completedOn: CreationOptional<string | null>;
  declare completedBy: CreationOptional<number | null>;
  declare completionNote: CreationOptional<string | null>;
  declare certificateNo: CreationOptional<string | null>;
  declare validUntil: CreationOptional<string | null>;
  declare evidenceDocumentId: CreationOptional<number | null>;
  declare notApplicableReason: CreationOptional<string | null>;
  declare closedBySource: CreationOptional<boolean>;
  declare escalationLevel: CreationOptional<number>;
  declare lastReminderOffset: CreationOptional<number | null>;
  declare overdueNotifiedAt: CreationOptional<Date | null>;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    const opt = (n: number) => ({ type: DataTypes.STRING(n), allowNull: true, defaultValue: null });
    const day = () => ({ type: DataTypes.DATEONLY, allowNull: true, defaultValue: null });
    ComplianceOccurrence.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        itemId: fkColumn(false),
        dueDate: { type: DataTypes.DATEONLY, allowNull: false },
        periodLabel: { type: DataTypes.STRING(40), allowNull: false },
        status: { type: DataTypes.STRING(14), allowNull: false, defaultValue: 'UPCOMING' },
        completedOn: day(),
        completedBy: fkColumn(true),
        completionNote: opt(500),
        certificateNo: opt(60),
        validUntil: day(),
        evidenceDocumentId: fkColumn(true),
        notApplicableReason: opt(300),
        closedBySource: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        escalationLevel: { type: DataTypes.TINYINT.UNSIGNED, allowNull: false, defaultValue: 0 },
        lastReminderOffset: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: true, defaultValue: null },
        overdueNotifiedAt: dateColumn(),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'compliance_occurrences' },
    );
  }
}
