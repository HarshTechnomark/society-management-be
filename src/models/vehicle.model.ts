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
  DeactivationReason,
  FuelType,
  PlateFormat,
  VehicleClass,
  VehicleStatus,
} from '../modules/parking/parking.constants';

/**
 * Module 19 section 7.3: a vehicle of a flat. Not paranoid (INACTIVE / REJECTED by status, anonymised by retention BR-19-65). `regNo` is the
 * normalised number (BR-19-23), NULL only after anonymisation. `activeRegKey` (generated, BR-19-25) is not mapped.
 */
export class Vehicle extends Model<InferAttributes<Vehicle>, InferCreationAttributes<Vehicle>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare unitId: number;
  declare ownerResidentId: CreationOptional<number | null>;
  declare registeredByUserId: CreationOptional<number | null>;
  declare regNo: string | null;
  declare regNoDisplay: string;
  declare plateFormat: PlateFormat;
  declare vehicleClass: VehicleClass;
  declare fuelType: CreationOptional<FuelType>;
  declare make: CreationOptional<string | null>;
  declare model: CreationOptional<string | null>;
  declare colour: CreationOptional<string | null>;
  declare status: VehicleStatus;
  declare isOverLimit: CreationOptional<boolean>;
  declare overLimitReason: CreationOptional<string | null>;
  declare rcFileId: CreationOptional<number | null>;
  declare insuranceFileId: CreationOptional<number | null>;
  declare pucFileId: CreationOptional<number | null>;
  declare insuranceValidTo: CreationOptional<string | null>;
  declare pucValidTo: CreationOptional<string | null>;
  declare insuranceReminderStage: CreationOptional<number>;
  declare pucReminderStage: CreationOptional<number>;
  declare verifiedBy: CreationOptional<number | null>;
  declare verifiedAt: CreationOptional<Date | null>;
  declare rejectReason: CreationOptional<string | null>;
  declare blockedReason: CreationOptional<string | null>;
  declare deactivatedAt: CreationOptional<Date | null>;
  declare deactivationReason: CreationOptional<DeactivationReason | null>;
  declare anonymisedAt: CreationOptional<Date | null>;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    const str = (n: number) => ({ type: DataTypes.STRING(n), allowNull: true, defaultValue: null });
    const date = () => ({ type: DataTypes.DATEONLY, allowNull: true, defaultValue: null });
    const stage = () => ({ type: DataTypes.TINYINT.UNSIGNED, allowNull: false, defaultValue: 0 });
    Vehicle.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        unitId: fkColumn(false),
        ownerResidentId: fkColumn(true),
        registeredByUserId: fkColumn(true),
        regNo: { type: DataTypes.STRING(12), allowNull: true },
        regNoDisplay: { type: DataTypes.STRING(16), allowNull: false },
        plateFormat: { type: DataTypes.STRING(10), allowNull: false },
        vehicleClass: { type: DataTypes.STRING(12), allowNull: false },
        fuelType: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'PETROL' },
        make: str(40),
        model: str(40),
        colour: str(30),
        status: { type: DataTypes.STRING(24), allowNull: false },
        isOverLimit: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        overLimitReason: str(200),
        rcFileId: fkColumn(true),
        insuranceFileId: fkColumn(true),
        pucFileId: fkColumn(true),
        insuranceValidTo: date(),
        pucValidTo: date(),
        insuranceReminderStage: stage(),
        pucReminderStage: stage(),
        verifiedBy: fkColumn(true),
        verifiedAt: dateColumn(),
        rejectReason: str(300),
        blockedReason: str(300),
        deactivatedAt: dateColumn(),
        deactivationReason: str(20),
        anonymisedAt: dateColumn(),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'vehicles' },
    );
  }
}
