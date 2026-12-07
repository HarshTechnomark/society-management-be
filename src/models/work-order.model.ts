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
  AssigneeType,
  ChecklistResult,
  Priority,
  WorkOrderSource,
  WorkOrderStatus,
  WorkType,
} from '../modules/vendors/vendors.constants';

/** Module 21 section 7.8: a work order (schedule, ticket or ad hoc). Versioned, never deleted (gapless `WORK_ORDER` series). */
export class WorkOrder extends Model<InferAttributes<WorkOrder>, InferCreationAttributes<WorkOrder>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare workOrderNo: string;
  declare source: WorkOrderSource;
  declare scheduleId: CreationOptional<number | null>;
  declare occurrenceKey: CreationOptional<string | null>;
  declare ticketId: CreationOptional<number | null>;
  declare assetId: CreationOptional<number | null>;
  declare locationNodeId: CreationOptional<number | null>;
  declare unitId: CreationOptional<number | null>;
  declare title: string;
  declare description: CreationOptional<string | null>;
  declare workType: WorkType;
  declare priority: CreationOptional<Priority>;
  declare assigneeType: CreationOptional<AssigneeType>;
  declare assigneeStaffId: CreationOptional<number | null>;
  declare assigneeVendorId: CreationOptional<number | null>;
  declare assigneeUserId: CreationOptional<number | null>;
  declare vendorContractId: CreationOptional<number | null>;
  declare purchaseOrderId: CreationOptional<number | null>;
  declare dueAt: Date;
  declare responseDueAt: CreationOptional<Date | null>;
  declare slaBreached: CreationOptional<boolean>;
  declare status: CreationOptional<WorkOrderStatus>;
  declare holdReason: CreationOptional<string | null>;
  declare assignedAt: CreationOptional<Date | null>;
  declare acceptedAt: CreationOptional<Date | null>;
  declare startedAt: CreationOptional<Date | null>;
  declare completedAt: CreationOptional<Date | null>;
  declare completedBy: CreationOptional<number | null>;
  declare completionNote: CreationOptional<string | null>;
  declare verifiedAt: CreationOptional<Date | null>;
  declare verifiedBy: CreationOptional<number | null>;
  declare signOffNote: CreationOptional<string | null>;
  declare reopenCount: CreationOptional<number>;
  declare rating: CreationOptional<number | null>;
  declare labourCostPaise: CreationOptional<number>;
  declare materialCostPaise: CreationOptional<number>;
  declare otherCostPaise: CreationOptional<number>;
  declare totalCostPaise: CreationOptional<number>;
  declare meterReadingMilli: CreationOptional<number | null>;
  declare downtimeMinutes: CreationOptional<number | null>;
  declare checklistTemplateId: CreationOptional<number | null>;
  declare checklistRunId: CreationOptional<number | null>;
  declare checklistResult: CreationOptional<ChecklistResult | null>;
  declare photoRequired: CreationOptional<boolean>;
  declare overdueNotifiedAt: CreationOptional<Date | null>;
  declare cancelledAt: CreationOptional<Date | null>;
  declare cancelReason: CreationOptional<string | null>;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    const str = (n: number) => ({ type: DataTypes.STRING(n), allowNull: true, defaultValue: null });
    const money = () => ({ type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 });
    WorkOrder.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        workOrderNo: { type: DataTypes.STRING(30), allowNull: false },
        source: { type: DataTypes.STRING(10), allowNull: false },
        scheduleId: fkColumn(true),
        occurrenceKey: str(30),
        ticketId: fkColumn(true),
        assetId: fkColumn(true),
        locationNodeId: fkColumn(true),
        unitId: fkColumn(true),
        title: { type: DataTypes.STRING(150), allowNull: false },
        description: str(2000),
        workType: { type: DataTypes.STRING(12), allowNull: false },
        priority: { type: DataTypes.STRING(2), allowNull: false, defaultValue: 'P3' },
        assigneeType: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'UNASSIGNED' },
        assigneeStaffId: fkColumn(true),
        assigneeVendorId: fkColumn(true),
        assigneeUserId: fkColumn(true),
        vendorContractId: fkColumn(true),
        purchaseOrderId: fkColumn(true),
        dueAt: { type: DataTypes.DATE(3), allowNull: false },
        responseDueAt: dateColumn(),
        slaBreached: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        status: { type: DataTypes.STRING(12), allowNull: false, defaultValue: 'OPEN' },
        holdReason: str(300),
        assignedAt: dateColumn(),
        acceptedAt: dateColumn(),
        startedAt: dateColumn(),
        completedAt: dateColumn(),
        completedBy: fkColumn(true),
        completionNote: str(1000),
        verifiedAt: dateColumn(),
        verifiedBy: fkColumn(true),
        signOffNote: str(500),
        reopenCount: { type: DataTypes.TINYINT.UNSIGNED, allowNull: false, defaultValue: 0 },
        rating: { type: DataTypes.TINYINT.UNSIGNED, allowNull: true, defaultValue: null },
        labourCostPaise: money(),
        materialCostPaise: money(),
        otherCostPaise: money(),
        totalCostPaise: money(),
        meterReadingMilli: { type: DataTypes.BIGINT, allowNull: true, defaultValue: null },
        downtimeMinutes: { type: DataTypes.INTEGER.UNSIGNED, allowNull: true, defaultValue: null },
        checklistTemplateId: fkColumn(true),
        checklistRunId: fkColumn(true),
        checklistResult: str(8),
        photoRequired: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
        overdueNotifiedAt: dateColumn(),
        cancelledAt: dateColumn(),
        cancelReason: str(500),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'work_orders' },
    );
  }
}
