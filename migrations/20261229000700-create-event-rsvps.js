'use strict';
/**
 * Module 26 section 7.7: `event_rsvps` (one row per user per event; `headCount` generated). Fee invoices live in module 11 (`invoiceId`).
 * Prefix `rsvps`.
 */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE event_rsvps (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        eventId BIGINT UNSIGNED NOT NULL,
        userId BIGINT UNSIGNED NOT NULL,
        unitId BIGINT UNSIGNED NOT NULL,
        status VARCHAR(10) NOT NULL,
        guestCount TINYINT UNSIGNED NOT NULL DEFAULT 0,
        headCount TINYINT UNSIGNED GENERATED ALWAYS AS (1 + guestCount) STORED,
        note VARCHAR(200) NULL,
        waitlistedAt DATETIME(3) NULL,
        feeState VARCHAR(9) NOT NULL DEFAULT 'NONE',
        feePaise BIGINT NOT NULL DEFAULT 0,
        invoiceId BIGINT UNSIGNED NULL,
        respondedAt DATETIME(3) NOT NULL,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_rsvps_event_user (eventId, userId),
        KEY ix_rsvps_event_status (eventId, status, waitlistedAt, id),
        KEY ix_rsvps_user (societyId, userId, createdAt),
        KEY ix_rsvps_unit (unitId),
        KEY ix_rsvps_invoice (invoiceId),
        CONSTRAINT fk_rsvps_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_rsvps_event FOREIGN KEY (eventId) REFERENCES events (id) ON DELETE RESTRICT,
        CONSTRAINT fk_rsvps_user FOREIGN KEY (userId) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT fk_rsvps_unit FOREIGN KEY (unitId) REFERENCES units (id) ON DELETE RESTRICT,
        CONSTRAINT fk_rsvps_invoice FOREIGN KEY (invoiceId) REFERENCES invoices (id) ON DELETE RESTRICT,
        CONSTRAINT fk_rsvps_created_by FOREIGN KEY (createdBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_rsvps_updated_by FOREIGN KEY (updatedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT ck_rsvps_status CHECK (status IN ('GOING','MAYBE','NOT_GOING','WAITLISTED','CANCELLED')),
        CONSTRAINT ck_rsvps_fee_state CHECK (feeState IN ('NONE','BILLED','CREDITED','CANCELLED')),
        CONSTRAINT ck_rsvps_fee CHECK ((feeState = 'NONE' AND invoiceId IS NULL AND feePaise = 0) OR (feeState <> 'NONE' AND invoiceId IS NOT NULL AND feePaise > 0)),
        CONSTRAINT ck_rsvps_wait CHECK (status <> 'WAITLISTED' OR waitlistedAt IS NOT NULL),
        CONSTRAINT ck_rsvps_guests CHECK (guestCount <= 10)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS event_rsvps');
  },
};
