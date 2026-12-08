import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { fkColumn, idColumn, timestampColumns } from './_columns';
import type { KpiUnit, SnapshotScope } from '../modules/reports/reports.constants';

/**
 * Module 24 section 7.3: one nightly KPI value. Written only by the snapshot / risk jobs with `upsertKpiSnapshots` (reports.snapshots.ts),
 * which passes an explicit `fields` list: the generated `scopeSocietyId` is NOT an attribute and is never written.
 */
export class KpiSnapshot extends Model<InferAttributes<KpiSnapshot>, InferCreationAttributes<KpiSnapshot>> {
  declare id: CreationOptional<number>;
  declare scope: CreationOptional<SnapshotScope>;
  declare societyId: number | null;
  declare snapshotDate: string;
  declare kpiKey: string;
  declare dimensionKey: CreationOptional<string>;
  declare valueInt: number;
  declare unit: KpiUnit;
  declare computedAt: Date;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    KpiSnapshot.init(
      {
        id: idColumn,
        scope: { type: DataTypes.STRING(8), allowNull: false, defaultValue: 'SOCIETY' },
        societyId: fkColumn(true),
        snapshotDate: { type: DataTypes.DATEONLY, allowNull: false },
        kpiKey: { type: DataTypes.STRING(60), allowNull: false },
        dimensionKey: { type: DataTypes.STRING(40), allowNull: false, defaultValue: 'ALL' },
        valueInt: { type: DataTypes.BIGINT, allowNull: false },
        unit: { type: DataTypes.STRING(12), allowNull: false },
        computedAt: { type: DataTypes.DATE(3), allowNull: false },
        ...timestampColumns,
      },
      { sequelize, tableName: 'kpi_snapshots' },
    );
  }
}
