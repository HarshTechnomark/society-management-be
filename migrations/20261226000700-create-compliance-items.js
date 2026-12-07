'use strict';
/**
 * Module 23 section 7.7: `compliance_items` (society obligations from templates, custom, or a source module such as module 21 assets).
 * Paranoid. Prefix `ci`.
 */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE compliance_items (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        templateKey VARCHAR(40) NULL,
        title VARCHAR(150) NOT NULL,
        category VARCHAR(12) NOT NULL,
        itemType VARCHAR(30) NOT NULL,
        recurrence VARCHAR(16) NOT NULL,
        anchorDate DATE NULL,
        relativeMonths TINYINT UNSIGNED NULL,
        relativeDays SMALLINT NULL,
        leadDays SMALLINT UNSIGNED NOT NULL DEFAULT 30,
        reminderDays JSON NOT NULL,
        evidenceRequired TINYINT(1) NOT NULL DEFAULT 1,
        ownerUserId BIGINT UNSIGNED NULL,
        backupUserId BIGINT UNSIGNED NULL,
        guidance VARCHAR(500) NULL,
        verifyLocally TINYINT(1) NOT NULL DEFAULT 1,
        sourceModule VARCHAR(40) NULL,
        sourceType VARCHAR(40) NULL,
        sourceId BIGINT UNSIGNED NULL,
        sourceReference VARCHAR(60) NULL,
        status VARCHAR(8) NOT NULL DEFAULT 'ACTIVE',
        closedAt DATETIME(3) NULL,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        deletedAt DATETIME(3) NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_ci_source (societyId, sourceModule, sourceType, sourceId),
        KEY ix_ci_status (societyId, status, itemType),
        KEY ix_ci_owner (societyId, ownerUserId),
        KEY ix_ci_backup (backupUserId),
        CONSTRAINT fk_ci_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_ci_owner FOREIGN KEY (ownerUserId) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_ci_backup FOREIGN KEY (backupUserId) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_ci_created_by FOREIGN KEY (createdBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_ci_updated_by FOREIGN KEY (updatedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT ck_ci_category CHECK (category IN ('LEGAL','FINANCIAL','SAFETY','INSURANCE','OPERATIONS')),
        CONSTRAINT ck_ci_type CHECK (itemType IN ('AGM','STATUTORY_AUDIT','ANNUAL_RETURN','INCOME_TAX_RETURN','INSURANCE_RENEWAL','FIRE_NOC','LIFT_LICENCE','PRESSURE_VESSEL','ELECTRICAL_INSPECTION','POLLUTION_CONSENT','WATER_TANK_CLEANING','PEST_CONTROL','AMC_RENEWAL','COMMITTEE_ELECTION','OTHER')),
        CONSTRAINT ck_ci_recurrence CHECK (recurrence IN ('ONE_TIME','MONTHLY','QUARTERLY','HALF_YEARLY','YEARLY','FY_END_RELATIVE','SOURCE')),
        CONSTRAINT ck_ci_anchor CHECK (recurrence IN ('FY_END_RELATIVE','SOURCE') OR anchorDate IS NOT NULL),
        CONSTRAINT ck_ci_relative CHECK ((recurrence = 'FY_END_RELATIVE') = (relativeMonths IS NOT NULL AND relativeDays IS NOT NULL)),
        CONSTRAINT ck_ci_relative_range CHECK ((relativeMonths IS NULL OR relativeMonths <= 24) AND (relativeDays IS NULL OR relativeDays BETWEEN -60 AND 365)),
        CONSTRAINT ck_ci_lead CHECK (leadDays <= 180),
        CONSTRAINT ck_ci_reminders CHECK (JSON_TYPE(reminderDays) = 'ARRAY' AND JSON_LENGTH(reminderDays) BETWEEN 1 AND 5),
        CONSTRAINT ck_ci_source CHECK ((sourceModule IS NULL AND sourceType IS NULL AND sourceId IS NULL) OR (sourceModule IS NOT NULL AND sourceType IS NOT NULL AND sourceId IS NOT NULL)),
        CONSTRAINT ck_ci_source_rec CHECK ((recurrence = 'SOURCE') = (sourceModule IS NOT NULL)),
        CONSTRAINT ck_ci_status CHECK (status IN ('ACTIVE','PAUSED','CLOSED')),
        CONSTRAINT ck_ci_closed CHECK (status <> 'CLOSED' OR closedAt IS NOT NULL)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS compliance_items');
  },
};
