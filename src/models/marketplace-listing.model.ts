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
  ContactMode,
  FilterFlag,
  ItemCondition,
  ListingCategory,
  ListingStatus,
  ListingType,
  StatusReason,
} from '../modules/community/community.constants';

/** Module 26 section 7.8: a marketplace listing (SELL, BUY, FREE). Paranoid, versioned. `pricePaise` is BIGINT: read it with `Number()`. */
export class MarketplaceListing extends Model<
  InferAttributes<MarketplaceListing>,
  InferCreationAttributes<MarketplaceListing>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare sellerUserId: number;
  declare sellerUnitId: number;
  declare listingType: ListingType;
  declare category: ListingCategory;
  declare title: string;
  declare description: CreationOptional<string>;
  declare pricePaise: CreationOptional<number | null>;
  declare isNegotiable: CreationOptional<boolean>;
  declare itemCondition: CreationOptional<ItemCondition | null>;
  declare photoFileIds: CreationOptional<number[]>;
  declare contactMode: CreationOptional<ContactMode>;
  declare filterFlags: CreationOptional<FilterFlag[]>;
  declare status: ListingStatus;
  declare statusReason: CreationOptional<Exclude<StatusReason, 'FIRST_POSTS'> | null>;
  declare statusBeforeHide: CreationOptional<ListingStatus | null>;
  declare moderatedBy: CreationOptional<number | null>;
  declare moderatedAt: CreationOptional<Date | null>;
  declare moderationNote: CreationOptional<string | null>;
  declare openReportCount: CreationOptional<number>;
  declare interestCount: CreationOptional<number>;
  declare renewCount: CreationOptional<number>;
  declare publishedAt: CreationOptional<Date | null>;
  declare expiresAt: CreationOptional<Date | null>;
  declare expiryNoticeSentAt: CreationOptional<Date | null>;
  declare closedAt: CreationOptional<Date | null>;
  declare editedAt: CreationOptional<Date | null>;
  declare version: CreationOptional<number>;
  declare createdBy: CreationOptional<number | null>;
  declare updatedBy: CreationOptional<number | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
  declare deletedAt: CreationOptional<Date | null>;

  static initModel(sequelize: Sequelize): void {
    const u = (def = 0) => ({ type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: def });
    const s = (n: number) => ({ type: DataTypes.STRING(n), allowNull: true, defaultValue: null });
    MarketplaceListing.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        sellerUserId: fkColumn(false),
        sellerUnitId: fkColumn(false),
        listingType: { type: DataTypes.STRING(4), allowNull: false },
        category: { type: DataTypes.STRING(12), allowNull: false },
        title: { type: DataTypes.STRING(100), allowNull: false },
        description: { type: DataTypes.STRING(2000), allowNull: false, defaultValue: '' },
        pricePaise: { type: DataTypes.BIGINT, allowNull: true, defaultValue: null },
        isNegotiable: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        itemCondition: s(8),
        photoFileIds: { type: DataTypes.JSON, allowNull: false, defaultValue: () => [] },
        contactMode: { type: DataTypes.STRING(15), allowNull: false, defaultValue: 'FLAT_LABEL' },
        filterFlags: { type: DataTypes.JSON, allowNull: false, defaultValue: () => [] },
        status: { type: DataTypes.STRING(14), allowNull: false },
        statusReason: s(14),
        statusBeforeHide: s(14),
        moderatedBy: fkColumn(true),
        moderatedAt: dateColumn(),
        moderationNote: s(300),
        openReportCount: u(),
        interestCount: u(),
        renewCount: { type: DataTypes.TINYINT.UNSIGNED, allowNull: false, defaultValue: 0 },
        publishedAt: dateColumn(),
        expiresAt: dateColumn(),
        expiryNoticeSentAt: dateColumn(),
        closedAt: dateColumn(),
        editedAt: dateColumn(),
        version: u(1),
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
        deletedAt: dateColumn(),
      },
      { sequelize, tableName: 'marketplace_listings', paranoid: true },
    );
  }
}
