'use strict';
/** Module 18 section 7.2: `amenity_rules` (exactly one row per amenity, BR-18-7). PER_HOUR ⇔ FREE_DURATION and headcount ≤ capacity are service rules. */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE amenity_rules (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        amenityId BIGINT UNSIGNED NOT NULL,
        eligibleRelations JSON NOT NULL DEFAULT (JSON_ARRAY('OWNER','TENANT','FAMILY')),
        ownerOfRentedUnitCanBook TINYINT(1) NOT NULL DEFAULT 0,
        minNoticeMinutes INT UNSIGNED NOT NULL DEFAULT 120,
        maxAdvanceDays SMALLINT UNSIGNED NOT NULL DEFAULT 60,
        maxBookingsPerUnitPerWeek TINYINT UNSIGNED NULL,
        maxBookingsPerUnitPerMonth TINYINT UNSIGNED NULL,
        maxActiveBookingsPerUnit TINYINT UNSIGNED NULL,
        maxHeadcountPerBooking SMALLINT UNSIGNED NULL,
        closedOnHolidays TINYINT(1) NOT NULL DEFAULT 0,
        pricingModel VARCHAR(10) NOT NULL DEFAULT 'FREE',
        memberRatePaise BIGINT NOT NULL DEFAULT 0,
        guestBookingAllowed TINYINT(1) NOT NULL DEFAULT 0,
        guestRatePaise BIGINT NOT NULL DEFAULT 0,
        weekendSurchargePct DECIMAL(9,4) NOT NULL DEFAULT 0.0000,
        paymentMode VARCHAR(16) NOT NULL DEFAULT 'NONE',
        depositPaise BIGINT NOT NULL DEFAULT 0,
        requiresApproval TINYINT(1) NOT NULL DEFAULT 0,
        checkInRequired TINYINT(1) NOT NULL DEFAULT 1,
        waitlistEnabled TINYINT(1) NOT NULL DEFAULT 0,
        cancellationTiers JSON NOT NULL DEFAULT (JSON_ARRAY(JSON_OBJECT('minHoursBefore', 0, 'refundPct', '100.0000'))),
        cancelCutoffMinutes INT UNSIGNED NOT NULL DEFAULT 0,
        duesBlockExempt TINYINT(1) NOT NULL DEFAULT 0,
        termsText VARCHAR(2000) NULL,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_amenity_rules_amenity (amenityId),
        KEY ix_amenity_rules_society (societyId),
        CONSTRAINT fk_amenity_rules_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_amenity_rules_amenity FOREIGN KEY (amenityId) REFERENCES amenities (id) ON DELETE RESTRICT,
        CONSTRAINT ck_rules_pricing CHECK (pricingModel IN ('FREE','PER_SLOT','PER_HOUR')),
        CONSTRAINT ck_rules_payment_mode CHECK (paymentMode IN ('NONE','PAY_NOW','CHARGE_TO_UNIT')),
        CONSTRAINT ck_rules_notice CHECK (minNoticeMinutes <= 10080),
        CONSTRAINT ck_rules_advance CHECK (maxAdvanceDays BETWEEN 1 AND 365),
        CONSTRAINT ck_rules_limits CHECK ((maxBookingsPerUnitPerWeek IS NULL OR maxBookingsPerUnitPerWeek BETWEEN 1 AND 50) AND (maxBookingsPerUnitPerMonth IS NULL OR maxBookingsPerUnitPerMonth BETWEEN 1 AND 100) AND (maxActiveBookingsPerUnit IS NULL OR maxActiveBookingsPerUnit BETWEEN 1 AND 20) AND (maxHeadcountPerBooking IS NULL OR maxHeadcountPerBooking BETWEEN 1 AND 2000)),
        CONSTRAINT ck_rules_cutoff CHECK (cancelCutoffMinutes <= 10080),
        CONSTRAINT ck_rules_free CHECK (pricingModel <> 'FREE' OR (memberRatePaise = 0 AND guestRatePaise = 0)),
        CONSTRAINT ck_rules_payment_none CHECK (paymentMode <> 'NONE' OR (pricingModel = 'FREE' AND depositPaise = 0)),
        CONSTRAINT ck_rules_deposit CHECK (depositPaise = 0 OR (depositPaise BETWEEN 100 AND 10000000 AND paymentMode = 'PAY_NOW')),
        CONSTRAINT ck_rules_rates CHECK (memberRatePaise BETWEEN 0 AND 10000000 AND guestRatePaise BETWEEN 0 AND 10000000),
        CONSTRAINT ck_rules_surcharge CHECK (weekendSurchargePct BETWEEN 0 AND 200)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS amenity_rules');
  },
};
