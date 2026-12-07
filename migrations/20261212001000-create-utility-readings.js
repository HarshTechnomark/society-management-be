'use strict';
/**
 * Module 21 section 7.10: `utility_readings`. Versioned (RECORDED rows can be edited); only RECORDED rows are hard-deleted (BR-21-67).
 * `readingDateKey` (generated) backs BR-21-63 (one live reading per meter and date). `photoFileId` has no FK (files outside MySQL). Prefix `urd` (`ur` is module 09 `unit_residents`; the spec names `ck_ur_consumption`, `ck_ur_reset` are kept).
 */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE utility_readings (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        meterId BIGINT UNSIGNED NOT NULL,
        readingDate DATE NOT NULL,
        readingDateKey DATE GENERATED ALWAYS AS (IF(status IN ('RECORDED','APPROVED'), readingDate, NULL)) STORED,
        readAt DATETIME(3) NOT NULL,
        readingMilli BIGINT NOT NULL,
        consumptionMilli BIGINT NOT NULL DEFAULT 0,
        previousReadingId BIGINT UNSIGNED NULL,
        readingType VARCHAR(10) NOT NULL DEFAULT 'NORMAL',
        source VARCHAR(10) NOT NULL DEFAULT 'MANUAL',
        photoFileId BIGINT UNSIGNED NULL,
        flag VARCHAR(6) NOT NULL DEFAULT 'NONE',
        status VARCHAR(10) NOT NULL DEFAULT 'RECORDED',
        note VARCHAR(300) NULL,
        resetReason VARCHAR(300) NULL,
        statusReason VARCHAR(300) NULL,
        approvedBy BIGINT UNSIGNED NULL,
        approvedAt DATETIME(3) NULL,
        billedAt DATETIME(3) NULL,
        billedRef VARCHAR(40) NULL,
        workOrderId BIGINT UNSIGNED NULL,
        importRef CHAR(36) NULL,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_ur_meter_date (meterId, readingDateKey),
        KEY ix_ur_meter_date (meterId, readingDate),
        KEY ix_ur_status (societyId, status, readingDate),
        KEY ix_ur_billing (societyId, readingDate, status, meterId),
        KEY ix_ur_import (societyId, importRef),
        KEY ix_ur_photo (photoFileId),
        CONSTRAINT fk_urd_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_urd_meter FOREIGN KEY (meterId) REFERENCES utility_meters (id) ON DELETE RESTRICT,
        CONSTRAINT fk_urd_previous FOREIGN KEY (previousReadingId) REFERENCES utility_readings (id) ON DELETE RESTRICT,
        CONSTRAINT fk_urd_work_order FOREIGN KEY (workOrderId) REFERENCES work_orders (id) ON DELETE RESTRICT,
        CONSTRAINT fk_urd_approved_by FOREIGN KEY (approvedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_urd_created_by FOREIGN KEY (createdBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_urd_updated_by FOREIGN KEY (updatedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT ck_urd_reading CHECK (readingMilli BETWEEN 0 AND 1000000000000000),
        CONSTRAINT ck_urd_type CHECK (readingType IN ('NORMAL','RESET','ESTIMATED')),
        CONSTRAINT ck_urd_source CHECK (source IN ('MANUAL','IMPORT','WORK_ORDER')),
        CONSTRAINT ck_urd_flag CHECK (flag IN ('NONE','HIGH','ZERO')),
        CONSTRAINT ck_urd_status CHECK (status IN ('RECORDED','APPROVED','REJECTED','VOID')),
        CONSTRAINT ck_ur_consumption CHECK (consumptionMilli >= 0),
        CONSTRAINT ck_ur_reset CHECK (readingType <> 'RESET' OR resetReason IS NOT NULL)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS utility_readings');
  },
};
