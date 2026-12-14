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
  EventAudience,
  EventCategory,
  EventStatus,
  FeeMode,
  VenueType,
} from '../modules/community/community.constants';

/**
 * Module 26 section 7.2: a community event (table `events`). Named `CommunityEvent` so it never shadows the global `Event` class.
 * Paranoid (drafts), versioned. `feePerHeadPaise` is BIGINT: read it with `Number()`.
 */
export class CommunityEvent extends Model<
  InferAttributes<CommunityEvent>,
  InferCreationAttributes<CommunityEvent>
> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare organiserUserId: number;
  declare organiserUnitId: CreationOptional<number | null>;
  declare groupId: CreationOptional<number | null>;
  declare title: string;
  declare description: CreationOptional<string>;
  declare category: CreationOptional<EventCategory>;
  declare startAt: Date;
  declare endAt: Date;
  declare venueType: VenueType;
  declare locationNodeId: CreationOptional<number | null>;
  declare bookingId: CreationOptional<number | null>;
  declare venueText: CreationOptional<string | null>;
  declare audience: CreationOptional<EventAudience>;
  declare buildingId: CreationOptional<number | null>;
  declare capacity: CreationOptional<number | null>;
  declare maxGuestsPerRsvp: CreationOptional<number>;
  declare allowWaitlist: CreationOptional<boolean>;
  declare rsvpDeadlineAt: CreationOptional<Date | null>;
  declare feeMode: CreationOptional<FeeMode>;
  declare collectionId: CreationOptional<number | null>;
  declare feePerHeadPaise: CreationOptional<number | null>;
  declare feeDueDate: CreationOptional<string | null>;
  declare coverFileId: CreationOptional<number | null>;
  declare confirmedHeadCount: CreationOptional<number>;
  declare status: CreationOptional<EventStatus>;
  declare reviewNote: CreationOptional<string | null>;
  declare publishedAt: CreationOptional<Date | null>;
  declare cancelledAt: CreationOptional<Date | null>;
  declare cancelledBy: CreationOptional<number | null>;
  declare cancelReason: CreationOptional<string | null>;
  declare completedAt: CreationOptional<Date | null>;
  declare reminderSentAt: CreationOptional<Date | null>;
  declare venueAlertSentAt: CreationOptional<Date | null>;
  declare version: CreationOptional<number>;
  declare createdBy: CreationOptional<number | null>;
  declare updatedBy: CreationOptional<number | null>;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;
  declare deletedAt: CreationOptional<Date | null>;

  static initModel(sequelize: Sequelize): void {
    const str = (n: number, allowNull = true) => ({
      type: DataTypes.STRING(n),
      allowNull,
      ...(allowNull ? { defaultValue: null } : {}),
    });
    CommunityEvent.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        organiserUserId: fkColumn(false),
        organiserUnitId: fkColumn(true),
        groupId: fkColumn(true),
        title: str(120, false),
        description: { type: DataTypes.STRING(5000), allowNull: false, defaultValue: '' },
        category: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'OTHER' },
        startAt: dateColumn(false),
        endAt: dateColumn(false),
        venueType: str(8, false),
        locationNodeId: fkColumn(true),
        bookingId: fkColumn(true),
        venueText: str(160),
        audience: { type: DataTypes.STRING(8), allowNull: false, defaultValue: 'ALL' },
        buildingId: fkColumn(true),
        capacity: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: true, defaultValue: null },
        maxGuestsPerRsvp: { type: DataTypes.TINYINT.UNSIGNED, allowNull: false, defaultValue: 4 },
        allowWaitlist: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
        rsvpDeadlineAt: dateColumn(),
        feeMode: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'NONE' },
        collectionId: fkColumn(true),
        feePerHeadPaise: { type: DataTypes.BIGINT, allowNull: true, defaultValue: null },
        feeDueDate: { type: DataTypes.DATEONLY, allowNull: true, defaultValue: null },
        coverFileId: fkColumn(true),
        confirmedHeadCount: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
        status: { type: DataTypes.STRING(14), allowNull: false, defaultValue: 'DRAFT' },
        reviewNote: str(300),
        publishedAt: dateColumn(),
        cancelledAt: dateColumn(),
        cancelledBy: fkColumn(true),
        cancelReason: str(300),
        completedAt: dateColumn(),
        reminderSentAt: dateColumn(),
        venueAlertSentAt: dateColumn(),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
        deletedAt: dateColumn(),
      },
      { sequelize, modelName: 'CommunityEvent', tableName: 'events', paranoid: true },
    );
  }
}
