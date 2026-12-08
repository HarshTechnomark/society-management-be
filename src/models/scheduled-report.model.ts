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
  ExportFormat,
  Frequency,
  PauseReason,
  RunStatus,
  ScheduleRecipient,
  ScheduleStatus,
  SortDir,
} from '../modules/reports/reports.constants';

/**
 * Module 24 section 7.2: a report delivered by e-mail on a DAILY / WEEKLY / MONTHLY slot in society time (`nextRunAt` UTC, set only while
 * ACTIVE). `lastExportFileId` is a plain id (README D3). Not paranoid. Versioned.
 */
export class ScheduledReport extends Model<
  InferAttributes<ScheduledReport>,
  InferCreationAttributes<ScheduledReport>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare ownerUserId: number;
  declare name: string;
  declare savedReportId: CreationOptional<number | null>;
  declare reportKey: string;
  declare paramsJson: Record<string, unknown>;
  declare columnsJson: CreationOptional<string[] | null>;
  declare sortBy: CreationOptional<string | null>;
  declare sortDir: CreationOptional<SortDir>;
  declare format: ExportFormat;
  declare frequency: Frequency;
  declare dayOfWeek: CreationOptional<number | null>;
  declare dayOfMonth: CreationOptional<number | null>;
  declare timeOfDay: string;
  declare recipientsJson: ScheduleRecipient[];
  declare status: CreationOptional<ScheduleStatus>;
  declare pauseReason: CreationOptional<PauseReason | null>;
  declare nextRunAt: CreationOptional<Date | null>;
  declare lastRunAt: CreationOptional<Date | null>;
  declare lastRunStatus: CreationOptional<RunStatus | null>;
  declare lastRunSkipped: CreationOptional<number>;
  declare lastError: CreationOptional<string | null>;
  declare consecutiveFailures: CreationOptional<number>;
  declare lastExportFileId: CreationOptional<number | null>;
  declare lastExportExpiresAt: CreationOptional<Date | null>;
  declare version: CreationOptional<number>;
  declare createdBy: CreationOptional<number | null>;
  declare updatedBy: CreationOptional<number | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    const tiny = () => ({ type: DataTypes.TINYINT.UNSIGNED, allowNull: true, defaultValue: null });
    ScheduledReport.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        ownerUserId: fkColumn(false),
        name: { type: DataTypes.STRING(80), allowNull: false },
        savedReportId: fkColumn(true),
        reportKey: { type: DataTypes.STRING(60), allowNull: false },
        paramsJson: { type: DataTypes.JSON, allowNull: false },
        columnsJson: { type: DataTypes.JSON, allowNull: true, defaultValue: null },
        sortBy: { type: DataTypes.STRING(40), allowNull: true, defaultValue: null },
        sortDir: { type: DataTypes.STRING(4), allowNull: false, defaultValue: 'DESC' },
        format: { type: DataTypes.STRING(5), allowNull: false },
        frequency: { type: DataTypes.STRING(8), allowNull: false },
        dayOfWeek: tiny(),
        dayOfMonth: tiny(),
        timeOfDay: { type: DataTypes.CHAR(5), allowNull: false },
        recipientsJson: { type: DataTypes.JSON, allowNull: false },
        status: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'ACTIVE' },
        pauseReason: { type: DataTypes.STRING(20), allowNull: true, defaultValue: null },
        nextRunAt: dateColumn(),
        lastRunAt: dateColumn(),
        lastRunStatus: { type: DataTypes.STRING(8), allowNull: true, defaultValue: null },
        lastRunSkipped: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: false, defaultValue: 0 },
        lastError: { type: DataTypes.STRING(300), allowNull: true, defaultValue: null },
        consecutiveFailures: { type: DataTypes.TINYINT.UNSIGNED, allowNull: false, defaultValue: 0 },
        lastExportFileId: fkColumn(true),
        lastExportExpiresAt: dateColumn(),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'scheduled_reports' },
    );
  }
}
