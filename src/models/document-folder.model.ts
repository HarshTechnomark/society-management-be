import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { dateColumn, fkColumn, idColumn, timestampColumns } from './_columns';
import type { AccessMode, SystemFolderKey } from '../modules/documents/documents.constants';

/** Module 23 section 7.1: a library folder (at most 4 levels, access mode, legal hold). Paranoid; generated `parentKey` / `activeKey` are not model attributes. Versioned. */
export class DocumentFolder extends Model<
  InferAttributes<DocumentFolder>,
  InferCreationAttributes<DocumentFolder>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare parentId: CreationOptional<number | null>;
  declare name: string;
  declare description: CreationOptional<string | null>;
  declare systemKey: CreationOptional<SystemFolderKey | null>;
  declare accessMode: CreationOptional<AccessMode>;
  declare roleKeys: CreationOptional<string[] | null>;
  declare depth: CreationOptional<number>;
  declare sortOrder: CreationOptional<number>;
  declare legalHold: CreationOptional<boolean>;
  declare legalHoldReason: CreationOptional<string | null>;
  declare legalHoldAt: CreationOptional<Date | null>;
  declare legalHoldBy: CreationOptional<number | null>;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
  declare deletedAt: CreationOptional<Date | null>;

  static initModel(sequelize: Sequelize): void {
    const opt = (n: number) => ({ type: DataTypes.STRING(n), allowNull: true, defaultValue: null });
    DocumentFolder.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        parentId: fkColumn(true),
        name: { type: DataTypes.STRING(100), allowNull: false },
        description: opt(300),
        systemKey: opt(30),
        accessMode: { type: DataTypes.STRING(15), allowNull: false, defaultValue: 'COMMITTEE_ONLY' },
        roleKeys: { type: DataTypes.JSON, allowNull: true, defaultValue: null },
        depth: { type: DataTypes.TINYINT.UNSIGNED, allowNull: false, defaultValue: 1 },
        sortOrder: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: false, defaultValue: 0 },
        legalHold: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        legalHoldReason: opt(300),
        legalHoldAt: dateColumn(),
        legalHoldBy: fkColumn(true),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
        deletedAt: dateColumn(),
      },
      { sequelize, tableName: 'document_folders', paranoid: true },
    );
  }
}
