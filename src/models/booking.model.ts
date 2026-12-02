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
  BookedFor,
  BookerRelation,
  BookingDepositStatus,
  BookingStatus,
  CancelSource,
  CheckInMethod,
  DamageStatus,
  HoldReason,
  PaymentMode,
  PricingModel,
  RateType,
} from '../modules/amenities/amenities.constants';
import type { PriceSnapshot } from '../modules/amenities/amenities.types';

/**
 * Module 18 section 7.4: a booking. Financial references live here, so rows are never deleted (the `beforeDestroy` hooks throw; only the module 05
 * purge deletes, with raw SQL). `exclusiveSlotKey` (generated, BR-18-23) is not mapped. `checkInToken` is never logged, audited, exported or
 * listed (section 13). DECIMAL `refundPct` comes back as a string.
 */
export class Booking extends Model<InferAttributes<Booking>, InferCreationAttributes<Booking>> {
  declare id: CreationOptional<number>;
  declare societyId: number;
  declare bookingNo: string;
  declare amenityId: number;
  declare bookedFor: CreationOptional<BookedFor>;
  declare unitId: number | null;
  declare bookedByUserId: number;
  declare bookerRelation: BookerRelation;
  declare isAdminBooking: CreationOptional<boolean>;
  declare rulesOverridden: CreationOptional<boolean>;
  declare overrideReason: CreationOptional<string | null>;
  declare isForGuests: CreationOptional<boolean>;
  declare purpose: CreationOptional<string | null>;
  declare headcount: CreationOptional<number>;
  declare actualHeadcount: CreationOptional<number | null>;
  declare localDate: string;
  declare startAt: Date;
  declare endAt: Date;
  declare blockEndAt: Date;
  declare nights: CreationOptional<number | null>;
  declare slotLabel: string;
  declare isExclusive: boolean;
  declare status: BookingStatus;
  declare holdReason: CreationOptional<HoldReason | null>;
  declare holdExpiresAt: CreationOptional<Date | null>;
  declare waitlistedAt: CreationOptional<Date | null>;
  declare pricingModel: PricingModel;
  declare rateType: CreationOptional<RateType>;
  declare ratePaise: CreationOptional<number>;
  declare baseFeePaise: CreationOptional<number>;
  declare surchargePaise: CreationOptional<number>;
  declare feePaise: CreationOptional<number>;
  declare depositPaise: CreationOptional<number>;
  declare paymentMode: PaymentMode;
  declare priceSnapshot: PriceSnapshot;
  declare chargeInvoiceId: CreationOptional<number | null>;
  declare chargeTotalPaise: CreationOptional<number>;
  declare depositId: CreationOptional<number | null>;
  declare depositInvoiceId: CreationOptional<number | null>;
  declare depositStatus: CreationOptional<BookingDepositStatus>;
  declare depositRefundedPaise: CreationOptional<number>;
  declare depositSettleRequestedAt: CreationOptional<Date | null>;
  declare paymentOrderId: CreationOptional<number | null>;
  declare paidAt: CreationOptional<Date | null>;
  declare approvalRequestId: CreationOptional<number | null>;
  declare decidedAt: CreationOptional<Date | null>;
  declare decidedByUserId: CreationOptional<number | null>;
  declare decisionNote: CreationOptional<string | null>;
  declare cancelledAt: CreationOptional<Date | null>;
  declare cancelledByUserId: CreationOptional<number | null>;
  declare cancelSource: CreationOptional<CancelSource | null>;
  declare cancelReason: CreationOptional<string | null>;
  declare blackoutId: CreationOptional<number | null>;
  declare refundPct: CreationOptional<string | null>;
  declare creditedPaise: CreationOptional<number>;
  declare checkInToken: CreationOptional<string | null>;
  declare checkedInAt: CreationOptional<Date | null>;
  declare checkedInByUserId: CreationOptional<number | null>;
  declare checkInMethod: CreationOptional<CheckInMethod | null>;
  declare checkedOutAt: CreationOptional<Date | null>;
  declare completedAt: CreationOptional<Date | null>;
  declare noShowAt: CreationOptional<Date | null>;
  declare expiredAt: CreationOptional<Date | null>;
  declare damageStatus: CreationOptional<DamageStatus>;
  declare damageProposedPaise: CreationOptional<number>;
  declare damageNote: CreationOptional<string | null>;
  declare damageRecordedByUserId: CreationOptional<number | null>;
  declare damageRecordedAt: CreationOptional<Date | null>;
  declare damageDecidedByUserId: CreationOptional<number | null>;
  declare damageDecidedAt: CreationOptional<Date | null>;
  declare damageChargedPaise: CreationOptional<number>;
  declare damageDeductedPaise: CreationOptional<number>;
  declare damageInvoiceId: CreationOptional<number | null>;
  declare remindedAt: CreationOptional<Date | null>;
  declare version: CreationOptional<number>;
  declare createdBy: number | null;
  declare updatedBy: number | null;
  declare createdAt: CreationOptional<Date>;
  declare updatedAt: CreationOptional<Date>;

  static initModel(sequelize: Sequelize): void {
    const money = () => ({ type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 });
    const str = (n: number) => ({ type: DataTypes.STRING(n), allowNull: true, defaultValue: null });
    const refuse = () => {
      throw new Error('bookings are never deleted (only the module 05 purge removes them)');
    };
    Booking.init(
      {
        id: idColumn,
        societyId: fkColumn(false),
        bookingNo: { type: DataTypes.STRING(30), allowNull: false },
        amenityId: fkColumn(false),
        bookedFor: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'UNIT' },
        unitId: fkColumn(true),
        bookedByUserId: fkColumn(false),
        bookerRelation: { type: DataTypes.STRING(10), allowNull: false },
        isAdminBooking: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        rulesOverridden: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        overrideReason: str(300),
        isForGuests: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
        purpose: str(200),
        headcount: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: false, defaultValue: 1 },
        actualHeadcount: { type: DataTypes.SMALLINT.UNSIGNED, allowNull: true, defaultValue: null },
        localDate: { type: DataTypes.DATEONLY, allowNull: false },
        startAt: dateColumn(false),
        endAt: dateColumn(false),
        blockEndAt: dateColumn(false),
        nights: { type: DataTypes.TINYINT.UNSIGNED, allowNull: true, defaultValue: null },
        slotLabel: { type: DataTypes.STRING(40), allowNull: false },
        isExclusive: { type: DataTypes.BOOLEAN, allowNull: false },
        status: { type: DataTypes.STRING(20), allowNull: false },
        holdReason: str(10),
        holdExpiresAt: dateColumn(),
        waitlistedAt: dateColumn(),
        pricingModel: { type: DataTypes.STRING(10), allowNull: false },
        rateType: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'MEMBER' },
        ratePaise: money(),
        baseFeePaise: money(),
        surchargePaise: money(),
        feePaise: money(),
        depositPaise: money(),
        paymentMode: { type: DataTypes.STRING(16), allowNull: false },
        priceSnapshot: { type: DataTypes.JSON, allowNull: false },
        chargeInvoiceId: fkColumn(true),
        chargeTotalPaise: money(),
        depositId: fkColumn(true),
        depositInvoiceId: fkColumn(true),
        depositStatus: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'NONE' },
        depositRefundedPaise: money(),
        depositSettleRequestedAt: dateColumn(),
        paymentOrderId: fkColumn(true),
        paidAt: dateColumn(),
        approvalRequestId: fkColumn(true),
        decidedAt: dateColumn(),
        decidedByUserId: fkColumn(true),
        decisionNote: str(500),
        cancelledAt: dateColumn(),
        cancelledByUserId: fkColumn(true),
        cancelSource: str(10),
        cancelReason: str(500),
        blackoutId: fkColumn(true),
        refundPct: { type: DataTypes.DECIMAL(9, 4), allowNull: true, defaultValue: null },
        creditedPaise: money(),
        checkInToken: { type: DataTypes.CHAR(32), allowNull: true, defaultValue: null },
        checkedInAt: dateColumn(),
        checkedInByUserId: fkColumn(true),
        checkInMethod: str(12),
        checkedOutAt: dateColumn(),
        completedAt: dateColumn(),
        noShowAt: dateColumn(),
        expiredAt: dateColumn(),
        damageStatus: { type: DataTypes.STRING(10), allowNull: false, defaultValue: 'NONE' },
        damageProposedPaise: money(),
        damageNote: str(1000),
        damageRecordedByUserId: fkColumn(true),
        damageRecordedAt: dateColumn(),
        damageDecidedByUserId: fkColumn(true),
        damageDecidedAt: dateColumn(),
        damageChargedPaise: money(),
        damageDeductedPaise: money(),
        damageInvoiceId: fkColumn(true),
        remindedAt: dateColumn(),
        version: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false, defaultValue: 1 },
        createdBy: fkColumn(true),
        updatedBy: fkColumn(true),
        ...timestampColumns,
      },
      {
        sequelize,
        tableName: 'bookings',
        hooks: { beforeDestroy: refuse, beforeBulkDestroy: refuse },
      },
    );
  }
}
