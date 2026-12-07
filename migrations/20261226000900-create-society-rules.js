'use strict';
/**
 * Module 23 section 7.10: `society_rules` (one row per rule version; drafts hard-deleted, published versions never). `publishedKey` /
 * `draftKey` keep one PUBLISHED and one DRAFT per key. Prefix `sr`.
 */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE society_rules (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        ruleKey VARCHAR(40) NOT NULL,
        versionNo INT UNSIGNED NOT NULL DEFAULT 1,
        title VARCHAR(150) NOT NULL,
        category VARCHAR(14) NOT NULL,
        body TEXT NOT NULL,
        status VARCHAR(10) NOT NULL DEFAULT 'DRAFT',
        effectiveFrom DATE NULL,
        publishedAt DATETIME(3) NULL,
        publishedBy BIGINT UNSIGNED NULL,
        retiredAt DATETIME(3) NULL,
        retireReason VARCHAR(300) NULL,
        isFineable TINYINT(1) NOT NULL DEFAULT 0,
        defaultFinePaise BIGINT NOT NULL DEFAULT 0,
        maxFinePaise BIGINT NOT NULL DEFAULT 0,
        firstOffenceWarning TINYINT(1) NOT NULL DEFAULT 0,
        escalation JSON NULL,
        requiresAck TINYINT(1) NOT NULL DEFAULT 0,
        ackNoticeId BIGINT UNSIGNED NULL,
        bylawRef VARCHAR(100) NULL,
        resolutionRef VARCHAR(100) NULL,
        isSystem TINYINT(1) NOT NULL DEFAULT 0,
        publishedKey TINYINT UNSIGNED GENERATED ALWAYS AS (IF(status = 'PUBLISHED', 1, NULL)) STORED,
        draftKey TINYINT UNSIGNED GENERATED ALWAYS AS (IF(status = 'DRAFT', 1, NULL)) STORED,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_rules_version (societyId, ruleKey, versionNo),
        UNIQUE KEY uq_rules_published (societyId, ruleKey, publishedKey),
        UNIQUE KEY uq_rules_draft (societyId, ruleKey, draftKey),
        KEY ix_rules_status (societyId, status, category),
        KEY ix_rules_notice (ackNoticeId),
        CONSTRAINT fk_sr_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_sr_notice FOREIGN KEY (ackNoticeId) REFERENCES notices (id) ON DELETE SET NULL,
        CONSTRAINT fk_sr_published_by FOREIGN KEY (publishedBy) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT fk_sr_created_by FOREIGN KEY (createdBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_sr_updated_by FOREIGN KEY (updatedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT ck_sr_key CHECK (REGEXP_LIKE(ruleKey, '^[A-Z][A-Z0-9_]{1,39}$', 'c')),
        CONSTRAINT ck_sr_category CHECK (category IN ('NOISE','PARKING','PETS','WASTE','COMMON_AREAS','RENOVATION','SAFETY','GENERAL')),
        CONSTRAINT ck_sr_status CHECK (status IN ('DRAFT','PUBLISHED','SUPERSEDED','RETIRED')),
        CONSTRAINT ck_sr_version CHECK (versionNo >= 1),
        CONSTRAINT ck_sr_fine CHECK (isFineable = 1 OR defaultFinePaise = 0),
        CONSTRAINT ck_sr_fine_range CHECK (defaultFinePaise >= 0 AND defaultFinePaise <= maxFinePaise AND maxFinePaise <= 1000000),
        CONSTRAINT ck_sr_published CHECK (status = 'DRAFT' OR (effectiveFrom IS NOT NULL AND publishedAt IS NOT NULL)),
        CONSTRAINT ck_sr_retired CHECK (status <> 'RETIRED' OR retiredAt IS NOT NULL),
        CONSTRAINT ck_sr_escalation CHECK (escalation IS NULL OR JSON_TYPE(escalation) = 'ARRAY')
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS society_rules');
  },
};
