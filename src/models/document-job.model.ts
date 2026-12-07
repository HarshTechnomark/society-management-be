import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { dateColumn, fkColumn, idColumn, timestampColumns } from './_columns';
import type { DocumentJobKind, DocumentJobStatus } from '../modules/documents/documents.constants';

/** Module 23 section README D2: status row of a handover / audit pack or a register export (`runningPackKey` is not an attribute). Versioned. */
export class DocumentJob extends Model<InferAttributes<DocumentJob>, InferCreationAttributes<DocumentJob>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare kind: DocumentJobKind;
  declare params: Record<string, unknown>;
  declare status: CreationOptional<DocumentJobStatus>;
  declare fileId: CreationOptional<number | null>;
  declare documentCount: CreationOptional<number | null>;
  declare errorCode: CreationOptional<string | null>;
  declare requestedBy: CreationOptional<number | null>;
  declare startedAt: CreationOptional<Date | null>;
  declare completedAt: CreationOptional<Date | null>;
  declare expiresAt: CreationOptional<Date | null>;
  declare version: CreationOptional<number>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    const opt = (n: number) => ({ type: DataTypes.STRING(n), allowNull: true, defaultValue: null });
    DocumentJob.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        kind: { type: DataTypes.STRING(16), allowNull: false },
        params: { type: DataTypes.JSON, allowNull: false },
        status: { type: DataTypes.STRING(8), allowNull: false, defaultValue: 'QUEUED' },
        fileId: fkColumn(true),
        documentCount: { type: DataTypes.INTEGER.UNSIGNED, allowNull: true, defaultValue: null },
        errorCode: opt(40),
        requestedBy: fkColumn(true),
        startedAt: dateColumn(),
        completedAt: dateColumn(),
        expiresAt: dateColumn(),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        ...timestampColumns,
      },
      { sequelize, tableName: 'document_jobs' },
    );
  }
}
