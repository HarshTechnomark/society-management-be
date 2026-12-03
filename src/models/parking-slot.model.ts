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
  EvChargerType,
  SizeCategory,
  SlotStatus,
  SlotUsage,
  StructureType,
  VehicleClass,
} from '../modules/parking/parking.constants';

/**
 * Module 19 section 7.1: a parking slot. Not paranoid (ARCHIVED by status). The generated keys `activeCodeKey`, `activeUnitKey` and
 * `activeMeterKey` (BR-19-1, BR-19-5, BR-19-6) are not mapped. DECIMAL `evRatedKw` comes back as a string (`'7.4'`).
 */
export class ParkingSlot extends Model<InferAttributes<ParkingSlot>, InferCreationAttributes<ParkingSlot>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare slotCode: string;
  declare structureType: StructureType;
  declare vehicleClass: VehicleClass;
  declare slotUsage: CreationOptional<SlotUsage>;
  declare isCovered: CreationOptional<boolean>;
  declare sizeCategory: CreationOptional<SizeCategory>;
  declare levelLabel: CreationOptional<string | null>;
  declare locationNodeId: CreationOptional<number | null>;
  declare unitId: CreationOptional<number | null>;
  declare isEvCharging: CreationOptional<boolean>;
  declare evChargerType: CreationOptional<EvChargerType | null>;
  declare evRatedKw: CreationOptional<string | null>;
  declare evMeterId: CreationOptional<number | null>;
  declare mapX: CreationOptional<number | null>;
  declare mapY: CreationOptional<number | null>;
  declare status: CreationOptional<SlotStatus>;
  declare archivedAt: CreationOptional<Date | null>;
  declare notes: CreationOptional<string | null>;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    const str = (n: number) => ({ type: DataTypes.STRING(n), allowNull: true, defaultValue: null });
    ParkingSlot.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        slotCode: { type: DataTypes.STRING(20), allowNull: false },
        structureType: { type: DataTypes.STRING(20), allowNull: false },
        vehicleClass: { type: DataTypes.STRING(12), allowNull: false },
        slotUsage: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'RESIDENT' },
        isCovered: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
        sizeCategory: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'STANDARD' },
        levelLabel: str(20),
        locationNodeId: fkColumn(true),
        unitId: fkColumn(true),
        isEvCharging: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        evChargerType: str(16),
        evRatedKw: { type: DataTypes.DECIMAL(4, 1), allowNull: true, defaultValue: null },
        evMeterId: fkColumn(true),
        mapX: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: true, defaultValue: null },
        mapY: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: true, defaultValue: null },
        status: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'ACTIVE' },
        archivedAt: dateColumn(),
        notes: str(300),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'parking_slots' },
    );
  }
}
