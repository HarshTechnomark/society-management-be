'use strict';
/**
 * Module 26 section 7.1: `groups` (interest groups and clubs). `groups` is a reserved word in MySQL 8: raw SQL must quote it
 * (`` `groups` ``). `activeNameKey` is generated so PENDING_REVIEW and ACTIVE names are unique per society (BR-26-49); NULLs never clash.
 * `deletedAt` is set only by purge-safe admin tools, never by the API. Prefix `groups`.
 */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE \`groups\` (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        name VARCHAR(60) NOT NULL,
        description VARCHAR(500) NOT NULL DEFAULT '',
        category VARCHAR(10) NOT NULL DEFAULT 'OTHER',
        joinPolicy VARCHAR(6) NOT NULL DEFAULT 'OPEN',
        status VARCHAR(14) NOT NULL,
        memberCount INT UNSIGNED NOT NULL DEFAULT 0,
        reviewNote VARCHAR(300) NULL,
        reviewedBy BIGINT UNSIGNED NULL,
        reviewedAt DATETIME(3) NULL,
        archivedAt DATETIME(3) NULL,
        archivedBy BIGINT UNSIGNED NULL,
        activeNameKey VARCHAR(60) GENERATED ALWAYS AS (IF(status IN ('PENDING_REVIEW','ACTIVE') AND deletedAt IS NULL, LOWER(name), NULL)) STORED,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        deletedAt DATETIME(3) NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_groups_name (societyId, activeNameKey),
        KEY ix_groups_list (societyId, status, name),
        CONSTRAINT fk_groups_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_groups_reviewed_by FOREIGN KEY (reviewedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_groups_archived_by FOREIGN KEY (archivedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_groups_created_by FOREIGN KEY (createdBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_groups_updated_by FOREIGN KEY (updatedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT ck_groups_category CHECK (category IN ('SPORTS','KIDS','SENIORS','HOBBY','CULTURAL','WELLNESS','PARENTS','OTHER')),
        CONSTRAINT ck_groups_policy CHECK (joinPolicy IN ('OPEN','CLOSED')),
        CONSTRAINT ck_groups_status CHECK (status IN ('PENDING_REVIEW','ACTIVE','ARCHIVED','REJECTED')),
        CONSTRAINT ck_groups_name CHECK (CHAR_LENGTH(TRIM(name)) >= 3)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS `groups`');
  },
};
