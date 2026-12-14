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
  FilterFlag,
  LostFoundCategory,
  LostFoundKind,
  LostFoundStatus,
} from '../modules/community/community.constants';

/** Module 26 section 7.10: a lost or found item with the claim flow. Paranoid, versioned. `verificationNote` is private (BR-26-55). */
export class LostFoundItem extends Model<
  InferAttributes<LostFoundItem>,
  InferCreationAttributes<LostFoundItem>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare kind: LostFoundKind;
  declare category: LostFoundCategory;
  declare title: string;
  declare description: CreationOptional<string>;
  declare verificationNote: CreationOptional<string | null>;
  declare happenedOn: string;
  declare locationNodeId: CreationOptional<number | null>;
  declare locationText: CreationOptional<string | null>;
  declare heldAtDesk: CreationOptional<boolean>;
  declare photoFileIds: CreationOptional<number[]>;
  declare filterFlags: CreationOptional<FilterFlag[]>;
  declare reporterUserId: number;
  declare reporterUnitId: number;
  declare counterpartyUserId: CreationOptional<number | null>;
  declare counterpartyUnitId: CreationOptional<number | null>;
  declare counterpartyMessage: CreationOptional<string | null>;
  declare counterpartyAt: CreationOptional<Date | null>;
  declare status: CreationOptional<LostFoundStatus>;
  declare statusReason: CreationOptional<'REPORTS' | 'MODERATOR' | 'SOCIETY_WORD' | null>;
  declare statusBeforeHide: CreationOptional<LostFoundStatus | null>;
  declare moderatedBy: CreationOptional<number | null>;
  declare moderatedAt: CreationOptional<Date | null>;
  declare moderationNote: CreationOptional<string | null>;
  declare openReportCount: CreationOptional<number>;
  declare resolvedAt: CreationOptional<Date | null>;
  declare resolvedBy: CreationOptional<number | null>;
  declare expiresAt: Date;
  declare editedAt: CreationOptional<Date | null>;
  declare version: CreationOptional<number>;
  declare createdBy: CreationOptional<number | null>;
  declare updatedBy: CreationOptional<number | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
  declare deletedAt: CreationOptional<Date | null>;

  static initModel(sequelize: Sequelize): void {
    const s = (n: number) => ({ type: DataTypes.STRING(n), allowNull: true, defaultValue: null });
    LostFoundItem.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        kind: { type: DataTypes.STRING(5), allowNull: false },
        category: { type: DataTypes.STRING(10), allowNull: false },
        title: { type: DataTypes.STRING(100), allowNull: false },
        description: { type: DataTypes.STRING(1000), allowNull: false, defaultValue: '' },
        verificationNote: s(200),
        happenedOn: { type: DataTypes.DATEONLY, allowNull: false },
        locationNodeId: fkColumn(true),
        locationText: s(120),
        heldAtDesk: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        photoFileIds: { type: DataTypes.JSON, allowNull: false, defaultValue: () => [] },
        filterFlags: { type: DataTypes.JSON, allowNull: false, defaultValue: () => [] },
        reporterUserId: fkColumn(false),
        reporterUnitId: fkColumn(false),
        counterpartyUserId: fkColumn(true),
        counterpartyUnitId: fkColumn(true),
        counterpartyMessage: s(500),
        counterpartyAt: dateColumn(),
        status: { type: DataTypes.STRING(14), allowNull: false, defaultValue: 'OPEN' },
        statusReason: s(14),
        statusBeforeHide: s(14),
        moderatedBy: fkColumn(true),
        moderatedAt: dateColumn(),
        moderationNote: s(300),
        openReportCount: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
        resolvedAt: dateColumn(),
        resolvedBy: fkColumn(true),
        expiresAt: dateColumn(false),
        editedAt: dateColumn(),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
        deletedAt: dateColumn(),
      },
      { sequelize, tableName: 'lost_found_items', paranoid: true },
    );
  }
}
