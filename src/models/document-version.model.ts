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

/**
 * Module 23 section 7.3: one immutable version of a library document. Append-only: no `updatedAt`; an update of any column other than
 * `purgedAt` throws (BR-23-6). A restored version reuses the file of the version it restores.
 */
export class DocumentVersion extends Model<
  InferAttributes<DocumentVersion>,
  InferCreationAttributes<DocumentVersion>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare documentId: number;
  declare versionNo: number;
  declare fileId: number;
  declare fileName: string;
  declare mimeType: string;
  declare sizeBytes: number;
  declare sha256: CreationOptional<string | null>;
  declare changeNote: CreationOptional<string | null>;
  declare restoredFromVersionNo: CreationOptional<number | null>;
  declare purgedAt: CreationOptional<Date | null>;
  declare createdBy: number | null;
  declare createdAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    DocumentVersion.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        documentId: fkColumn(false),
        versionNo: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
        fileId: fkColumn(false),
        fileName: { type: DataTypes.STRING(200), allowNull: false },
        mimeType: { type: DataTypes.STRING(100), allowNull: false },
        sizeBytes: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
        sha256: { type: DataTypes.CHAR(64), allowNull: true, defaultValue: null },
        changeNote: { type: DataTypes.STRING(300), allowNull: true, defaultValue: null },
        restoredFromVersionNo: { type: DataTypes.INTEGER.UNSIGNED, allowNull: true, defaultValue: null },
        purgedAt: dateColumn(),
        createdBy: fkColumn(true),
        createdAt: { type: DataTypes.DATE(3), allowNull: false, defaultValue: () => now() },
      },
      {
        sequelize,
        tableName: 'document_versions',
        updatedAt: false,
        hooks: {
          beforeUpdate(row) {
            const changed = (row.changed() || []) as string[];
            if (changed.some(c => c !== 'purgedAt'))
              throw new Error('document_versions are immutable (BR-23-6): only purgedAt may change');
          },
          beforeBulkUpdate(opts) {
            const fields = Object.keys((opts as { attributes?: object }).attributes ?? {});
            if (fields.some(c => c !== 'purgedAt'))
              throw new Error('document_versions are immutable (BR-23-6): only purgedAt may change');
          },
          beforeDestroy() {
            throw new Error('document_versions are never deleted by the app (BR-23-6)');
          },
        },
      },
    );
  }
}
