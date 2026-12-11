import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { fkColumn, idColumn, timestampColumns } from './_columns';

export type ExportStatus = 'NONE' | 'QUEUED' | 'RUNNING' | 'READY' | 'FAILED' | 'EXPIRED';
export interface HomeLayout {
  cardOrder?: string[] | null;
  hiddenCards?: string[] | null;
  quickActions?: string[] | null;
}

/** JSON column that always reads back as the default type (7.1: getters never return NULL). */
const json = (name: string, fallback: () => unknown) => ({
  type: DataTypes.JSON,
  allowNull: false,
  defaultValue: fallback(),
  get(this: Model): unknown {
    const v = this.getDataValue(name as never) as unknown;
    if (v === null || v === undefined) return fallback();
    return typeof v === 'string' ? JSON.parse(v) : v;
  },
});

/** Module 25 section 7.1: per-user resident app settings and personal data export state (user-level, no societyId). */
export class ResidentPreference extends Model<
  InferAttributes<ResidentPreference>,
  InferCreationAttributes<ResidentPreference>
> {
  declare id: CreationOptional<number>;
  declare userId: number;
  declare language: CreationOptional<string | null>;
  declare themeMode: CreationOptional<'SYSTEM' | 'LIGHT' | 'DARK'>;
  declare textSize: CreationOptional<'NORMAL' | 'LARGE' | 'XLARGE'>;
  declare highContrast: CreationOptional<boolean>;
  declare simpleMode: CreationOptional<boolean>;
  declare defaultUnitBySociety: CreationOptional<Record<string, number>>;
  declare homeLayout: CreationOptional<HomeLayout>;
  declare dismissedTips: CreationOptional<string[]>;
  declare lastSeenVersions: CreationOptional<Record<string, string>>;
  declare lastHomeSeenAt: CreationOptional<Date | null>;
  declare onboardingCompletedAt: CreationOptional<Date | null>;
  declare pushPromptSnoozedUntil: CreationOptional<Date | null>;
  declare dataExportStatus: CreationOptional<ExportStatus>;
  declare dataExportRequestedAt: CreationOptional<Date | null>;
  declare dataExportReadyAt: CreationOptional<Date | null>;
  declare dataExportExpiresAt: CreationOptional<Date | null>;
  declare aiConsent: CreationOptional<{ version: number; acceptedAt: string } | null>;
  declare dataExportFileId: CreationOptional<number | null>;
  declare dataExportError: CreationOptional<string | null>;
  declare version: CreationOptional<number>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    ResidentPreference.init(
      {
        id: idColumn,
        userId: fkColumn(false),
        language: { type: DataTypes.STRING(10), allowNull: true, defaultValue: null },
        themeMode: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'SYSTEM' },
        textSize: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'NORMAL' },
        highContrast: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        simpleMode: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        defaultUnitBySociety: json('defaultUnitBySociety', () => ({})),
        homeLayout: json('homeLayout', () => ({})),
        dismissedTips: json('dismissedTips', () => []),
        lastSeenVersions: json('lastSeenVersions', () => ({})),
        lastHomeSeenAt: { type: DataTypes.DATE(3), allowNull: true, defaultValue: null },
        onboardingCompletedAt: { type: DataTypes.DATE(3), allowNull: true, defaultValue: null },
        pushPromptSnoozedUntil: { type: DataTypes.DATE(3), allowNull: true, defaultValue: null },
        dataExportStatus: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'NONE' },
        dataExportRequestedAt: { type: DataTypes.DATE(3), allowNull: true, defaultValue: null },
        dataExportReadyAt: { type: DataTypes.DATE(3), allowNull: true, defaultValue: null },
        dataExportExpiresAt: { type: DataTypes.DATE(3), allowNull: true, defaultValue: null },
        aiConsent: { type: DataTypes.JSON, allowNull: true, defaultValue: null },
        dataExportFileId: fkColumn(true),
        dataExportError: { type: DataTypes.STRING(200), allowNull: true, defaultValue: null },
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        ...timestampColumns,
      },
      { sequelize, tableName: 'resident_preferences' },
    );
  }
}
