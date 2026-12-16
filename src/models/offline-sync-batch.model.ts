import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { dateColumn, fkColumn, idColumn, timestampColumns } from './_columns';

export const SYNC_BATCH_STATUSES = ['PROCESSING', 'COMPLETED', 'PARTIAL', 'FAILED'] as const;
export type SyncBatchStatus = (typeof SYNC_BATCH_STATUSES)[number];
export const BATCH_ITEM_STATUSES = ['APPLIED', 'DUPLICATE', 'CONFLICT', 'REJECTED'] as const;
export type BatchItemStatus = (typeof BATCH_ITEM_STATUSES)[number];

/** One element of `resultSummary` (spec 27 section 7.1): ids, types, statuses and codes only. */
export interface SyncResultSummaryItem {
  i: number;
  clientEventId: string;
  type: string;
  status: BatchItemStatus;
  entityType: string | null;
  entityId: number | null;
  code: string | null;
}

/**
 * Module 27 section 7.1: one batch of offline gate events received from a paired device. System-written (no `version`, no `deletedAt`);
 * hard-deleted after 90 days by `gate:sync-batch-purge`. Associations (declared in `models/index.ts`): `belongsTo(GuardDevice)`,
 * `GuardDevice.hasMany(OfflineSyncBatch)`, `belongsTo(User, { as: 'sender', foreignKey: 'createdBy' })`.
 */
export class OfflineSyncBatch extends Model<
  InferAttributes<OfflineSyncBatch>,
  InferCreationAttributes<OfflineSyncBatch>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare deviceId: number;
  declare clientBatchId: string;
  declare requestHash: string;
  declare status: CreationOptional<SyncBatchStatus>;
  declare attemptCount: CreationOptional<number>;
  declare schemaVersion: CreationOptional<number>;
  declare appVersion: string;
  declare recoveredFromQuarantine: CreationOptional<boolean>;
  declare eventCount: number;
  declare appliedCount: CreationOptional<number>;
  declare duplicateCount: CreationOptional<number>;
  declare conflictCount: CreationOptional<number>;
  declare rejectedCount: CreationOptional<number>;
  declare firstSeq: number;
  declare lastSeq: number;
  declare oldestEventAt: Date;
  declare newestEventAt: Date;
  declare deviceSentAt: Date;
  declare clockOffsetMs: CreationOptional<number>;
  declare receivedAt: Date;
  declare processingStartedAt: Date | null;
  declare completedAt: Date | null;
  declare resultSummary: SyncResultSummaryItem[] | null;
  declare createdBy: number;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    const count = () => ({ type: DataTypes.SMALLINT.UNSIGNED, allowNull: false, defaultValue: 0 });
    OfflineSyncBatch.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        deviceId: fkColumn(false),
        clientBatchId: { type: DataTypes.CHAR(36), allowNull: false },
        requestHash: { type: DataTypes.CHAR(64), allowNull: false },
        status: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'PROCESSING' },
        attemptCount: { type: DataTypes.TINYINT.UNSIGNED, allowNull: false, defaultValue: 1 },
        schemaVersion: { type: DataTypes.TINYINT.UNSIGNED, allowNull: false, defaultValue: 1 },
        appVersion: { type: DataTypes.STRING(20), allowNull: false },
        recoveredFromQuarantine: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        eventCount: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: false },
        appliedCount: count(),
        duplicateCount: count(),
        conflictCount: count(),
        rejectedCount: count(),
        firstSeq: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
        lastSeq: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
        oldestEventAt: dateColumn(false),
        newestEventAt: dateColumn(false),
        deviceSentAt: dateColumn(false),
        clockOffsetMs: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
        receivedAt: dateColumn(false),
        processingStartedAt: dateColumn(),
        completedAt: dateColumn(),
        resultSummary: { type: DataTypes.JSON, allowNull: true, defaultValue: null },
        createdBy: fkColumn(false),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'offline_sync_batches' },
    );
  }
}
