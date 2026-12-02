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
  AmenityStatus,
  AmenityType,
  BookingMode,
  SlotModel,
} from '../modules/amenities/amenities.constants';
import type { FixedSlot, OpeningHour } from '../modules/amenities/amenities.types';

/**
 * Module 18 section 7.1: a bookable facility. Paranoid (BR-18-9 soft delete). `activeNameKey` (generated, BR-18-1) is not mapped. `version` is
 * the optimistic lock the services bump themselves (as every module). TIME columns come back as `HH:mm:ss`.
 */
export class Amenity extends Model<InferAttributes<Amenity>, InferCreationAttributes<Amenity>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare name: string;
  declare amenityType: AmenityType;
  declare description: string | null;
  declare locationNodeId: number;
  declare coverPhotoFileId: number | null;
  declare capacity: number;
  declare bookingMode: CreationOptional<BookingMode>;
  declare slotModel: CreationOptional<SlotModel>;
  declare fixedSlots: FixedSlot[] | null;
  declare openingHours: OpeningHour[];
  declare slotGranularityMinutes: number | null;
  declare minDurationMinutes: number | null;
  declare maxDurationMinutes: number | null;
  declare bufferMinutes: CreationOptional<number>;
  declare checkInTime: string | null;
  declare checkOutTime: string | null;
  declare minNights: number | null;
  declare maxNights: number | null;
  declare status: CreationOptional<AmenityStatus>;
  declare inactiveReason: string | null;
  declare sortOrder: CreationOptional<number>;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
  declare deletedAt: CreationOptional<Date | null>;

  static initModel(sequelize: Sequelize): void {
    const small = (allowNull = true) => ({
      type: DataTypes.SMALLINT.UNSIGNED,
      allowNull,
      defaultValue: null,
    });
    const tiny = () => ({ type: DataTypes.TINYINT.UNSIGNED, allowNull: true, defaultValue: null });
    Amenity.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        name: { type: DataTypes.STRING(80), allowNull: false },
        amenityType: { type: DataTypes.STRING(20), allowNull: false },
        description: { type: DataTypes.STRING(1000), allowNull: true, defaultValue: null },
        locationNodeId: fkColumn(false),
        coverPhotoFileId: fkColumn(true),
        capacity: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: false },
        bookingMode: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'EXCLUSIVE' },
        slotModel: { type: DataTypes.STRING(15), allowNull: false, defaultValue: 'FREE_DURATION' },
        fixedSlots: { type: DataTypes.JSON, allowNull: true, defaultValue: null },
        openingHours: { type: DataTypes.JSON, allowNull: false },
        slotGranularityMinutes: small(),
        minDurationMinutes: small(),
        maxDurationMinutes: small(),
        bufferMinutes: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: false, defaultValue: 0 },
        checkInTime: { type: DataTypes.TIME, allowNull: true, defaultValue: null },
        checkOutTime: { type: DataTypes.TIME, allowNull: true, defaultValue: null },
        minNights: tiny(),
        maxNights: tiny(),
        status: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'ACTIVE' },
        inactiveReason: { type: DataTypes.STRING(300), allowNull: true, defaultValue: null },
        sortOrder: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: false, defaultValue: 0 },
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
        deletedAt: dateColumn(),
      },
      { sequelize, tableName: 'amenities', paranoid: true },
    );
  }
}
