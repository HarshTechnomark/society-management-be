import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { dateColumn, fkColumn, idColumn, timestampColumns } from './_columns';
import type { BlackoutKind } from '../modules/amenities/amenities.constants';

/** Module 18 section 7.3: a closure of one amenity (`amenityId`) or of all amenities (NULL). Not paranoid. */
export class AmenityBlackout extends Model<
  InferAttributes<AmenityBlackout>,
  InferCreationAttributes<AmenityBlackout>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare amenityId: number | null;
  declare kind: BlackoutKind;
  declare title: string;
  declare startAt: Date;
  declare endAt: Date;
  declare cancelExisting: CreationOptional<boolean>;
  declare cancelledCount: CreationOptional<number>;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    AmenityBlackout.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        amenityId: fkColumn(true),
        kind: { type: DataTypes.STRING(15), allowNull: false },
        title: { type: DataTypes.STRING(120), allowNull: false },
        startAt: dateColumn(false),
        endAt: dateColumn(false),
        cancelExisting: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
        cancelledCount: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'amenity_blackouts' },
    );
  }
}
