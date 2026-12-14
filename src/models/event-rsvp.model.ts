import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { dateColumn, fkColumn, idColumn, timestampColumns } from './_columns';
import type { FeeState, RsvpStatus } from '../modules/community/community.constants';

/**
 * Module 26 section 7.7: one user's RSVP to an event. Versioned. The generated `headCount` (1 + guestCount) is not mapped: compute it
 * as `1 + guestCount` or read it with a raw attribute. `feePaise` is BIGINT: read it with `Number()`.
 */
export class EventRsvp extends Model<InferAttributes<EventRsvp>, InferCreationAttributes<EventRsvp>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare eventId: number;
  declare userId: number;
  declare unitId: number;
  declare status: RsvpStatus;
  declare guestCount: CreationOptional<number>;
  declare note: CreationOptional<string | null>;
  declare waitlistedAt: CreationOptional<Date | null>;
  declare feeState: CreationOptional<FeeState>;
  declare feePaise: CreationOptional<number>;
  declare invoiceId: CreationOptional<number | null>;
  declare respondedAt: Date;
  declare version: CreationOptional<number>;
  declare createdBy: CreationOptional<number | null>;
  declare updatedBy: CreationOptional<number | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    EventRsvp.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        eventId: fkColumn(false),
        userId: fkColumn(false),
        unitId: fkColumn(false),
        status: { type: DataTypes.STRING(10), allowNull: false },
        guestCount: { type: DataTypes.TINYINT.UNSIGNED, allowNull: false, defaultValue: 0 },
        note: { type: DataTypes.STRING(200), allowNull: true, defaultValue: null },
        waitlistedAt: dateColumn(),
        feeState: { type: DataTypes.STRING(9), allowNull: false, defaultValue: 'NONE' },
        feePaise: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
        invoiceId: fkColumn(true),
        respondedAt: dateColumn(false),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'event_rsvps' },
    );
  }
}
