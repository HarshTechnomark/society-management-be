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
  LedgerKind,
  LedgerStatus,
  ReportTarget,
  SanctionReason,
  SanctionType,
} from '../modules/community/community.constants';

/** The spec's generated `dedupeKey`: `<actorUserId>:<targetType>:<targetId>`, null for SANCTION rows (kept equal by `ck_pr_dedupe`). */
export const ledgerDedupeKey = (r: {
  kind: LedgerKind;
  actorUserId: number;
  targetType: ReportTarget;
  targetId: number;
}): string | null =>
  r.kind === 'SANCTION' ? null : `${Number(r.actorUserId)}:${r.targetType}:${Number(r.targetId)}`;

/**
 * Module 26 section 7.6: the reports, blocks and sanctions ledger. EVERY query filters on `kind`. `dedupeKey` is filled here (README D2):
 * never set it by hand; `uq_pr_once (kind, dedupeKey)` gives one report per reporter and target and one block row per pair.
 */
export class PostReport extends Model<InferAttributes<PostReport>, InferCreationAttributes<PostReport>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare kind: LedgerKind;
  declare targetType: ReportTarget;
  declare targetId: number;
  declare targetUserId: number;
  declare actorUserId: number;
  declare actorUnitId: CreationOptional<number | null>;
  declare reasonCode: CreationOptional<SanctionReason | null>;
  declare details: CreationOptional<string | null>;
  declare sanctionType: CreationOptional<SanctionType | null>;
  declare status: LedgerStatus;
  declare endsAt: CreationOptional<Date | null>;
  declare sourceReportId: CreationOptional<number | null>;
  declare resolvedBy: CreationOptional<number | null>;
  declare resolvedAt: CreationOptional<Date | null>;
  declare resolutionNote: CreationOptional<string | null>;
  declare dedupeKey: CreationOptional<string | null>;
  declare version: CreationOptional<number>;
  declare createdBy: CreationOptional<number | null>;
  declare updatedBy: CreationOptional<number | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    PostReport.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        kind: { type: DataTypes.STRING(8), allowNull: false },
        targetType: { type: DataTypes.STRING(10), allowNull: false },
        targetId: fkColumn(false),
        targetUserId: fkColumn(false),
        actorUserId: fkColumn(false),
        actorUnitId: fkColumn(true),
        reasonCode: { type: DataTypes.STRING(16), allowNull: true, defaultValue: null },
        details: { type: DataTypes.STRING(500), allowNull: true, defaultValue: null },
        sanctionType: { type: DataTypes.STRING(12), allowNull: true, defaultValue: null },
        status: { type: DataTypes.STRING(9), allowNull: false },
        endsAt: dateColumn(),
        sourceReportId: fkColumn(true),
        resolvedBy: fkColumn(true),
        resolvedAt: dateColumn(),
        resolutionNote: { type: DataTypes.STRING(300), allowNull: true, defaultValue: null },
        dedupeKey: { type: DataTypes.STRING(60), allowNull: true, defaultValue: null },
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      {
        sequelize,
        tableName: 'post_reports',
        hooks: {
          beforeValidate: r => {
            r.dedupeKey = ledgerDedupeKey(r);
          },
          beforeBulkCreate: rows => {
            for (const r of rows) r.dedupeKey = ledgerDedupeKey(r);
          },
        },
      },
    );
  }
}
