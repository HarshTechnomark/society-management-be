import {
  DataTypes,
  Model,
  type CreationOptional,
  type InferAttributes,
  type InferCreationAttributes,
  type Sequelize,
} from 'sequelize';
import { fkColumn, idColumn, timestampColumns } from './_columns';
import type { EligibleRelation, PaymentMode, PricingModel } from '../modules/amenities/amenities.constants';
import type { CancellationTier } from '../modules/amenities/amenities.types';

/** Module 18 section 7.2: the one rules row of an amenity (BR-18-7). Not paranoid. `weekendSurchargePct` (DECIMAL) comes back as a string. */
export class AmenityRule extends Model<InferAttributes<AmenityRule>, InferCreationAttributes<AmenityRule>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare amenityId: number;
  declare eligibleRelations: CreationOptional<EligibleRelation[]>;
  declare ownerOfRentedUnitCanBook: CreationOptional<boolean>;
  declare minNoticeMinutes: CreationOptional<number>;
  declare maxAdvanceDays: CreationOptional<number>;
  declare maxBookingsPerUnitPerWeek: number | null;
  declare maxBookingsPerUnitPerMonth: number | null;
  declare maxActiveBookingsPerUnit: number | null;
  declare maxHeadcountPerBooking: number | null;
  declare closedOnHolidays: CreationOptional<boolean>;
  declare pricingModel: CreationOptional<PricingModel>;
  declare memberRatePaise: CreationOptional<number>;
  declare guestBookingAllowed: CreationOptional<boolean>;
  declare guestRatePaise: CreationOptional<number>;
  declare weekendSurchargePct: CreationOptional<string>;
  declare paymentMode: CreationOptional<PaymentMode>;
  declare depositPaise: CreationOptional<number>;
  declare requiresApproval: CreationOptional<boolean>;
  declare checkInRequired: CreationOptional<boolean>;
  declare waitlistEnabled: CreationOptional<boolean>;
  declare cancellationTiers: CreationOptional<CancellationTier[]>;
  declare cancelCutoffMinutes: CreationOptional<number>;
  declare duesBlockExempt: CreationOptional<boolean>;
  declare termsText: string | null;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    const bool = (d: boolean) => ({ type: DataTypes.BOOLEAN, allowNull: false, defaultValue: d });
    const money = () => ({ type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 });
    const tinyNull = () => ({ type: DataTypes.TINYINT.UNSIGNED, allowNull: true, defaultValue: null });
    AmenityRule.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        amenityId: fkColumn(false),
        eligibleRelations: {
          type: DataTypes.JSON,
          allowNull: false,
          defaultValue: ['OWNER', 'TENANT', 'FAMILY'],
        },
        ownerOfRentedUnitCanBook: bool(false),
        minNoticeMinutes: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 120 },
        maxAdvanceDays: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: false, defaultValue: 60 },
        maxBookingsPerUnitPerWeek: tinyNull(),
        maxBookingsPerUnitPerMonth: tinyNull(),
        maxActiveBookingsPerUnit: tinyNull(),
        maxHeadcountPerBooking: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: true, defaultValue: null },
        closedOnHolidays: bool(false),
        pricingModel: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'FREE' },
        memberRatePaise: money(),
        guestBookingAllowed: bool(false),
        guestRatePaise: money(),
        weekendSurchargePct: { type: DataTypes.DECIMAL(9, 4), allowNull: false, defaultValue: '0.0000' },
        paymentMode: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'NONE' },
        depositPaise: money(),
        requiresApproval: bool(false),
        checkInRequired: bool(true),
        waitlistEnabled: bool(false),
        cancellationTiers: {
          type: DataTypes.JSON,
          allowNull: false,
          defaultValue: [{ minHoursBefore: 0, refundPct: '100.0000' }],
        },
        cancelCutoffMinutes: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 0 },
        duesBlockExempt: bool(false),
        termsText: { type: DataTypes.STRING(2000), allowNull: true, defaultValue: null },
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      { sequelize, tableName: 'amenity_rules' },
    );
  }
}
