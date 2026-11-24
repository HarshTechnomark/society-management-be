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
  IncidentCategory,
  Severity,
  IncidentSource,
  IncidentStatus,
} from '../modules/gate/gate.constants';

/** Module 17 section 7.10: an incident report (guard, admin, SOS or patrol). */
export class SecurityIncident extends Model<
  InferAttributes<SecurityIncident>,
  InferCreationAttributes<SecurityIncident>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare title: string;
  declare category: IncidentCategory;
  declare severity: CreationOptional<Severity>;
  declare description: string;
  declare occurredAt: Date;
  declare locationNodeId: number | null;
  declare locationText: string | null;
  declare involvedUnitIds: CreationOptional<number[]>;
  declare source: IncidentSource;
  declare sosAlertId: number | null;
  declare status: CreationOptional<IncidentStatus>;
  declare reportedByUserId: number;
  declare assignedToUserId: number | null;
  declare actionNote: string | null;
  declare closedAt: Date | null;
  declare closedBy: number | null;
  declare closureNote: string | null;
  declare helpdeskTicketId: number | null;
  declare clientEventId: string | null;
  declare deviceRecordedAt: Date | null;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    SecurityIncident.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        title: { type: DataTypes.STRING(150), allowNull: false },
        category: { type: DataTypes.STRING(20), allowNull: false },
        severity: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'MEDIUM' },
        description: { type: DataTypes.TEXT, allowNull: false },
        occurredAt: dateColumn(false),
        locationNodeId: fkColumn(true),
        locationText: { type: DataTypes.STRING(150), allowNull: true, defaultValue: null },
        involvedUnitIds: { type: DataTypes.JSON, allowNull: false, defaultValue: () => [] },
        source: { type: DataTypes.STRING(10), allowNull: false },
        sosAlertId: fkColumn(true),
        status: { type: DataTypes.STRING(14), allowNull: false, defaultValue: 'OPEN' },
        reportedByUserId: fkColumn(false),
        assignedToUserId: fkColumn(true),
        actionNote: { type: DataTypes.STRING(2000), allowNull: true, defaultValue: null },
        closedAt: dateColumn(),
        closedBy: fkColumn(true),
        closureNote: { type: DataTypes.STRING(1000), allowNull: true, defaultValue: null },
        helpdeskTicketId: fkColumn(true),
        clientEventId: { type: DataTypes.CHAR(36), allowNull: true, defaultValue: null },
        deviceRecordedAt: dateColumn(),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'security_incidents' },
    );
  }
}
