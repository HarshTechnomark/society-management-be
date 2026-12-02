import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { now } from '../lib/clock';
import { dateColumn, fkColumn, idColumn } from './_columns';
import type { Observation, ScanInvalidReason, ScanMethod } from '../modules/gate/gate.constants';

/**
 * Module 17 section 7.9: one checkpoint scan. Append-only: no `updatedAt`, no `version`, and every update or delete through the model throws
 * (the module 05 purge deletes with raw SQL).
 */
export class PatrolScan extends Model<InferAttributes<PatrolScan>, InferCreationAttributes<PatrolScan>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare roundId: number;
  declare checkpointId: number;
  declare guardUserId: number;
  declare guardDeviceId: number | null;
  declare method: ScanMethod;
  declare scannedAt: Date;
  declare receivedAt: Date;
  declare latitude: string | null;
  declare longitude: string | null;
  declare accuracyMeters: number | null;
  declare distanceMeters: number | null;
  declare isValid: boolean;
  declare invalidReason: ScanInvalidReason | null;
  declare observation: CreationOptional<Observation>;
  declare note: string | null;
  declare photoFileId: number | null;
  declare incidentId: number | null;
  declare clientEventId: string | null;
  declare createdAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    PatrolScan.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        roundId: fkColumn(false),
        checkpointId: fkColumn(false),
        guardUserId: fkColumn(false),
        guardDeviceId: fkColumn(true),
        method: { type: DataTypes.STRING(6), allowNull: false },
        scannedAt: dateColumn(false),
        receivedAt: dateColumn(false),
        latitude: { type: DataTypes.DECIMAL(9, 6), allowNull: true, defaultValue: null },
        longitude: { type: DataTypes.DECIMAL(9, 6), allowNull: true, defaultValue: null },
        accuracyMeters: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: true, defaultValue: null },
        distanceMeters: { type: DataTypes.INTEGER.UNSIGNED, allowNull: true, defaultValue: null },
        isValid: { type: DataTypes.BOOLEAN, allowNull: false },
        invalidReason: { type: DataTypes.STRING(16), allowNull: true, defaultValue: null },
        observation: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'ALL_OK' },
        note: { type: DataTypes.STRING(300), allowNull: true, defaultValue: null },
        photoFileId: fkColumn(true),
        incidentId: fkColumn(true),
        clientEventId: { type: DataTypes.CHAR(36), allowNull: true, defaultValue: null },
        createdAt: { type: DataTypes.DATE(3), allowNull: false, defaultValue: () => now() },
      },
      {
        sequelize,
        tableName: 'patrol_scans',
        updatedAt: false,
        hooks: {
          beforeUpdate: () => {
            throw new Error('patrol_scans is append-only');
          },
          beforeBulkUpdate: () => {
            throw new Error('patrol_scans is append-only');
          },
          beforeDestroy: () => {
            throw new Error('patrol_scans is append-only');
          },
          beforeBulkDestroy: () => {
            throw new Error('patrol_scans is append-only');
          },
        },
      },
    );
  }
}
