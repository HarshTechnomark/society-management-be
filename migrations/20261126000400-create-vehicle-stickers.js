'use strict';
/**
 * Module 19 section 7.4: `vehicle_stickers` (stickers, RFID tags, FASTag links). `uq_vs_no` and `uq_vs_rfid` are for ever (a revoked or lost UID is
 * never re-issued, BR-19-36); `activeVehicleTagKey` backs one ISSUED sticker per vehicle per tag type (BR-19-35); `activeFastagKey` one ISSUED use
 * of a FASTag id.
 */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE vehicle_stickers (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        vehicleId BIGINT UNSIGNED NOT NULL,
        unitId BIGINT UNSIGNED NOT NULL,
        tagType VARCHAR(16) NOT NULL DEFAULT 'STICKER',
        stickerNo VARCHAR(30) NOT NULL,
        rfidUid VARCHAR(64) NULL,
        fastagId VARCHAR(32) NULL,
        status VARCHAR(10) NOT NULL DEFAULT 'ISSUED',
        issuedOn DATE NOT NULL,
        validTo DATE NULL,
        returnedOn DATE NULL,
        lostReportedOn DATE NULL,
        revokedAt DATETIME(3) NULL,
        revokeReason VARCHAR(300) NULL,
        replacedById BIGINT UNSIGNED NULL,
        feePaise BIGINT NOT NULL DEFAULT 0,
        feeInvoiceId BIGINT UNSIGNED NULL,
        renewalReminderFor DATE NULL,
        note VARCHAR(200) NULL,
        activeVehicleTagKey VARCHAR(40) GENERATED ALWAYS AS (IF(status = 'ISSUED', CONCAT(vehicleId, ':', tagType), NULL)) STORED,
        activeFastagKey VARCHAR(32) GENERATED ALWAYS AS (IF(status = 'ISSUED', fastagId, NULL)) STORED,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_vs_no (societyId, stickerNo),
        UNIQUE KEY uq_vs_rfid (societyId, rfidUid),
        UNIQUE KEY uq_vs_active_vehicle (societyId, activeVehicleTagKey),
        UNIQUE KEY uq_vs_active_fastag (societyId, activeFastagKey),
        KEY ix_vs_vehicle (vehicleId, status),
        KEY ix_vs_expiry (societyId, status, validTo),
        KEY ix_vs_unit (societyId, unitId),
        KEY ix_vs_unit_fk (unitId),
        KEY ix_vs_replaced_by (replacedById),
        KEY ix_vs_invoice (feeInvoiceId),
        KEY ix_vs_created_by (createdBy),
        KEY ix_vs_updated_by (updatedBy),
        CONSTRAINT fk_vs_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_vs_vehicle FOREIGN KEY (vehicleId) REFERENCES vehicles (id) ON DELETE RESTRICT,
        CONSTRAINT fk_vs_unit FOREIGN KEY (unitId) REFERENCES units (id) ON DELETE RESTRICT,
        CONSTRAINT fk_vs_replaced_by FOREIGN KEY (replacedById) REFERENCES vehicle_stickers (id) ON DELETE SET NULL,
        CONSTRAINT fk_vs_invoice FOREIGN KEY (feeInvoiceId) REFERENCES invoices (id) ON DELETE RESTRICT,
        CONSTRAINT fk_vs_created_by FOREIGN KEY (createdBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_vs_updated_by FOREIGN KEY (updatedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT ck_vs_tag_type CHECK (tagType IN ('STICKER','RFID_TAG','FASTAG_LINKED')),
        CONSTRAINT ck_vs_status CHECK (status IN ('ISSUED','RETURNED','LOST','REVOKED','EXPIRED','REPLACED')),
        CONSTRAINT ck_vs_rfid_format CHECK (rfidUid IS NULL OR REGEXP_LIKE(rfidUid, '^[0-9A-F]{8,64}$', 'c')),
        CONSTRAINT ck_vs_fastag_format CHECK (fastagId IS NULL OR REGEXP_LIKE(fastagId, '^[0-9A-F]{16,32}$', 'c')),
        CONSTRAINT ck_vs_rfid CHECK (tagType <> 'RFID_TAG' OR rfidUid IS NOT NULL),
        CONSTRAINT ck_vs_fastag CHECK (tagType <> 'FASTAG_LINKED' OR fastagId IS NOT NULL),
        CONSTRAINT ck_vs_fee CHECK (feePaise BETWEEN 0 AND 100000),
        CONSTRAINT ck_vs_valid CHECK (validTo IS NULL OR validTo >= issuedOn)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS vehicle_stickers');
  },
};
