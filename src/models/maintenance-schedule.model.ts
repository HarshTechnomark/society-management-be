import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { fkColumn, idColumn, timestampColumns } from './_columns';
import type {
  AssigneeType,
  Frequency,
  Priority,
  ScheduleStatus,
  ScheduleWorkType,
  TriggerType,
} from '../modules/vendors/vendors.constants';

/** Module 21 section 7.7: a preventive maintenance plan (calendar, meter or both). Versioned, not paranoid (ARCHIVED). */
export class MaintenanceSchedule extends Model<
  InferAttributes<MaintenanceSchedule>,
  InferCreationAttributes<MaintenanceSchedule>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare title: string;
  declare assetId: CreationOptional<number | null>;
  declare locationNodeId: CreationOptional<number | null>;
  declare workType: CreationOptional<ScheduleWorkType>;
  declare triggerType: CreationOptional<TriggerType>;
  declare frequency: CreationOptional<Frequency | null>;
  declare intervalCount: CreationOptional<number>;
  declare weekday: CreationOptional<number | null>;
  declare dayOfMonth: CreationOptional<number | null>;
  declare startDate: string;
  declare endDate: CreationOptional<string | null>;
  declare leadDays: CreationOptional<number>;
  declare graceDays: CreationOptional<number>;
  declare meterId: CreationOptional<number | null>;
  declare meterIntervalMilli: CreationOptional<number | null>;
  declare earlyWarningMilli: CreationOptional<number | null>;
  declare lastServiceMeterMilli: CreationOptional<number | null>;
  declare checklistTemplateId: CreationOptional<number | null>;
  declare assigneeType: CreationOptional<AssigneeType>;
  declare assigneeStaffId: CreationOptional<number | null>;
  declare assigneeVendorId: CreationOptional<number | null>;
  declare vendorContractId: CreationOptional<number | null>;
  declare priority: CreationOptional<Priority>;
  declare estimatedCostPaise: CreationOptional<number | null>;
  declare photoRequired: CreationOptional<boolean>;
  declare instructions: CreationOptional<string | null>;
  declare nextDueDate: CreationOptional<string | null>;
  declare lastGeneratedKey: CreationOptional<string | null>;
  declare lastCompletedOn: CreationOptional<string | null>;
  declare status: CreationOptional<ScheduleStatus>;
  declare statusReason: CreationOptional<string | null>;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    const tiny = () => ({ type: DataTypes.TINYINT.UNSIGNED, allowNull: true, defaultValue: null });
    const big = () => ({ type: DataTypes.BIGINT, allowNull: true, defaultValue: null });
    const date = () => ({ type: DataTypes.DATEONLY, allowNull: true, defaultValue: null });
    MaintenanceSchedule.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        title: { type: DataTypes.STRING(150), allowNull: false },
        assetId: fkColumn(true),
        locationNodeId: fkColumn(true),
        workType: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'PREVENTIVE' },
        triggerType: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'CALENDAR' },
        frequency: { type: DataTypes.STRING(12), allowNull: true, defaultValue: null },
        intervalCount: { type: DataTypes.TINYINT.UNSIGNED, allowNull: false, defaultValue: 1 },
        weekday: tiny(),
        dayOfMonth: tiny(),
        startDate: { type: DataTypes.DATEONLY, allowNull: false },
        endDate: date(),
        leadDays: { type: DataTypes.TINYINT.UNSIGNED, allowNull: false, defaultValue: 3 },
        graceDays: { type: DataTypes.TINYINT.UNSIGNED, allowNull: false, defaultValue: 7 },
        meterId: fkColumn(true),
        meterIntervalMilli: big(),
        earlyWarningMilli: big(),
        lastServiceMeterMilli: big(),
        checklistTemplateId: fkColumn(true),
        assigneeType: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'UNASSIGNED' },
        assigneeStaffId: fkColumn(true),
        assigneeVendorId: fkColumn(true),
        vendorContractId: fkColumn(true),
        priority: { type: DataTypes.STRING(2), allowNull: false, defaultValue: 'P3' },
        estimatedCostPaise: big(),
        photoRequired: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
        instructions: { type: DataTypes.STRING(2000), allowNull: true, defaultValue: null },
        nextDueDate: date(),
        lastGeneratedKey: { type: DataTypes.STRING(30), allowNull: true, defaultValue: null },
        lastCompletedOn: date(),
        status: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'ACTIVE' },
        statusReason: { type: DataTypes.STRING(300), allowNull: true, defaultValue: null },
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'maintenance_schedules' },
    );
  }
}
