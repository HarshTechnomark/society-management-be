'use strict';
/**
 * Module 20 section 7.3: `domestic_helps`. Paranoid, `version` for optimistic locking. `mobileActiveKey` backs BR-20-3 and
 * `passcodeActiveKey` BR-20-21 (both ignore REJECTED and deleted rows).
 * Deviation: `photoFileId` has no FK (module 01 keeps files outside MySQL, as modules 17 to 19).
 */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE domestic_helps (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        name VARCHAR(120) NOT NULL,
        mobile CHAR(10) NULL,
        gender VARCHAR(12) NULL,
        helpType VARCHAR(20) NOT NULL,
        photoFileId BIGINT UNSIGNED NULL,
        status VARCHAR(18) NOT NULL,
        statusReason VARCHAR(300) NULL,
        addedVia VARCHAR(10) NOT NULL,
        verificationStatus VARCHAR(14) NOT NULL DEFAULT 'NOT_SUBMITTED',
        passcodeLookup CHAR(64) NOT NULL,
        passcodeEnc VARBINARY(64) NOT NULL,
        qrVersion SMALLINT UNSIGNED NOT NULL DEFAULT 1,
        blacklistEntryId BIGINT UNSIGNED NULL,
        ratingAvgX100 SMALLINT UNSIGNED NULL,
        ratingCount INT UNSIGNED NOT NULL DEFAULT 0,
        emergencyContactName VARCHAR(120) NULL,
        emergencyContactMobile CHAR(10) NULL,
        address VARCHAR(300) NULL,
        approvedBy BIGINT UNSIGNED NULL,
        approvedAt DATETIME(3) NULL,
        mobileActiveKey CHAR(10) GENERATED ALWAYS AS (CASE WHEN status <> 'REJECTED' AND deletedAt IS NULL THEN mobile END) STORED,
        passcodeActiveKey CHAR(64) GENERATED ALWAYS AS (CASE WHEN status <> 'REJECTED' AND deletedAt IS NULL THEN passcodeLookup END) STORED,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        deletedAt DATETIME(3) NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_domestic_helps_mobile (societyId, mobileActiveKey),
        UNIQUE KEY uq_domestic_helps_passcode (societyId, passcodeActiveKey),
        KEY ix_domestic_helps_status (societyId, status, helpType),
        KEY ix_domestic_helps_name (societyId, name),
        KEY ix_domestic_helps_photo (photoFileId),
        KEY ix_domestic_helps_blacklist (blacklistEntryId),
        KEY ix_domestic_helps_approved_by (approvedBy),
        KEY ix_domestic_helps_created_by (createdBy),
        KEY ix_domestic_helps_updated_by (updatedBy),
        CONSTRAINT fk_dh_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_dh_blacklist FOREIGN KEY (blacklistEntryId) REFERENCES blacklist_entries (id) ON DELETE SET NULL,
        CONSTRAINT fk_dh_approved_by FOREIGN KEY (approvedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_dh_created_by FOREIGN KEY (createdBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_dh_updated_by FOREIGN KEY (updatedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT ck_dh_mobile CHECK (mobile IS NULL OR REGEXP_LIKE(mobile, '^[6-9][0-9]{9}$')),
        CONSTRAINT ck_dh_emergency_mobile CHECK (emergencyContactMobile IS NULL OR REGEXP_LIKE(emergencyContactMobile, '^[6-9][0-9]{9}$')),
        CONSTRAINT ck_dh_gender CHECK (gender IS NULL OR gender IN ('MALE','FEMALE','OTHER','UNDISCLOSED')),
        CONSTRAINT ck_dh_type CHECK (helpType IN ('MAID','COOK','DRIVER','NANNY','ELDERLY_CARE','CAR_CLEANER','LAUNDRY','TUTOR','OTHER')),
        CONSTRAINT ck_dh_status CHECK (status IN ('PENDING_APPROVAL','ACTIVE','INACTIVE','SUSPENDED','BLACKLISTED','REJECTED')),
        CONSTRAINT ck_dh_added_via CHECK (addedVia IN ('RESIDENT','ADMIN')),
        CONSTRAINT ck_dh_verification CHECK (verificationStatus IN ('NOT_SUBMITTED','SUBMITTED','VERIFIED','REJECTED','EXPIRED')),
        CONSTRAINT ck_dh_rating CHECK (ratingAvgX100 IS NULL OR ratingAvgX100 BETWEEN 100 AND 500)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS domestic_helps');
  },
};
