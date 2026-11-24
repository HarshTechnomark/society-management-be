'use strict';
/** Module 17 section 7.12: `blacklist_entries`. Photo columns have no foreign key: the `files` table belongs to module 01 (same as `users.photoFileId`). */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE blacklist_entries (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        personName VARCHAR(120) NULL,
        mobileHash CHAR(64) NULL,
        mobileLast4 CHAR(4) NULL,
        vehicleNumber VARCHAR(12) NULL,
        action VARCHAR(6) NOT NULL,
        reason VARCHAR(300) NOT NULL,
        photoFileId BIGINT UNSIGNED NULL,
        subjectType VARCHAR(8) NOT NULL DEFAULT 'VISITOR',
        subjectId BIGINT UNSIGNED NULL,
        status VARCHAR(8) NOT NULL DEFAULT 'ACTIVE',
        expiresAt DATETIME(3) NULL,
        removedAt DATETIME(3) NULL,
        removedBy BIGINT UNSIGNED NULL,
        removeReason VARCHAR(300) NULL,
        hitCount INT UNSIGNED NOT NULL DEFAULT 0,
        lastHitAt DATETIME(3) NULL,
        activeMobileKey CHAR(64) GENERATED ALWAYS AS (IF(status = 'ACTIVE', mobileHash, NULL)) STORED,
        activeVehicleKey VARCHAR(12) GENERATED ALWAYS AS (IF(status = 'ACTIVE', vehicleNumber, NULL)) STORED,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_bl_mobile (societyId, activeMobileKey),
        UNIQUE KEY uq_bl_vehicle (societyId, activeVehicleKey),
        KEY ix_bl_status (societyId, status, expiresAt),
        KEY ix_bl_name (societyId, personName),
        CONSTRAINT fk_bl_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT ck_bl_action CHECK (action IN ('BLOCK','WATCH')),
        CONSTRAINT ck_bl_subject CHECK (subjectType IN ('VISITOR','STAFF','HELP')),
        CONSTRAINT ck_bl_status CHECK (status IN ('ACTIVE','REMOVED')),
        CONSTRAINT ck_bl_identity CHECK (mobileHash IS NOT NULL OR vehicleNumber IS NOT NULL OR personName IS NOT NULL),
        CONSTRAINT ck_bl_name_only CHECK (NOT (mobileHash IS NULL AND vehicleNumber IS NULL AND action = 'BLOCK'))
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS blacklist_entries');
  },
};
