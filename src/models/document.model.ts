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
  DocumentCategory,
  DocumentStatus,
  RetentionClass,
} from '../modules/documents/documents.constants';

/** Module 23 section 7.2: a library document (tombstone when PURGED, never deleted). `searchText` is built by the service. Versioned. */
export class Document extends Model<InferAttributes<Document>, InferCreationAttributes<Document>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare folderId: number;
  declare title: string;
  declare category: DocumentCategory;
  declare description: CreationOptional<string | null>;
  declare tags: CreationOptional<string[] | null>;
  declare documentNo: CreationOptional<string | null>;
  declare financialYear: CreationOptional<string | null>;
  declare validFrom: CreationOptional<string | null>;
  declare validUntil: CreationOptional<string | null>;
  declare currentVersionId: CreationOptional<number | null>;
  declare versionCount: CreationOptional<number>;
  declare status: CreationOptional<DocumentStatus>;
  declare archivedAt: CreationOptional<Date | null>;
  declare archiveReason: CreationOptional<string | null>;
  declare purgedAt: CreationOptional<Date | null>;
  declare retentionClass: RetentionClass;
  declare retainUntil: CreationOptional<string | null>;
  declare legalHold: CreationOptional<boolean>;
  declare legalHoldReason: CreationOptional<string | null>;
  declare legalHoldAt: CreationOptional<Date | null>;
  declare legalHoldBy: CreationOptional<number | null>;
  declare sourceModule: CreationOptional<string | null>;
  declare sourceType: CreationOptional<string | null>;
  declare sourceId: CreationOptional<number | null>;
  declare searchText: CreationOptional<string>;
  declare extractedText: CreationOptional<string | null>;
  declare lastReminderOffset: CreationOptional<number | null>;
  declare expiredNotifiedAt: CreationOptional<Date | null>;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    const opt = (n: number) => ({ type: DataTypes.STRING(n), allowNull: true, defaultValue: null });
    const day = () => ({ type: DataTypes.DATEONLY, allowNull: true, defaultValue: null });
    Document.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        folderId: fkColumn(false),
        title: { type: DataTypes.STRING(200), allowNull: false },
        category: { type: DataTypes.STRING(15), allowNull: false },
        description: opt(1000),
        tags: { type: DataTypes.JSON, allowNull: true, defaultValue: null },
        documentNo: opt(60),
        financialYear: opt(7),
        validFrom: day(),
        validUntil: day(),
        currentVersionId: fkColumn(true),
        versionCount: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: false, defaultValue: 0 },
        status: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'ACTIVE' },
        archivedAt: dateColumn(),
        archiveReason: opt(300),
        purgedAt: dateColumn(),
        retentionClass: { type: DataTypes.STRING(10), allowNull: false },
        retainUntil: day(),
        legalHold: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        legalHoldReason: opt(300),
        legalHoldAt: dateColumn(),
        legalHoldBy: fkColumn(true),
        sourceModule: opt(40),
        sourceType: opt(40),
        sourceId: fkColumn(true),
        searchText: { type: DataTypes.STRING(2000), allowNull: false, defaultValue: '' },
        extractedText: { type: DataTypes.TEXT('medium'), allowNull: true, defaultValue: null },
        lastReminderOffset: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: true, defaultValue: null },
        expiredNotifiedAt: dateColumn(),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'documents' },
    );
  }
}
