'use strict';
/**
 * Module 23 section 7.1: `document_folders` (library tree, at most 4 levels, four access modes, legal hold). Paranoid; `parentKey` and
 * `activeKey` are generated so live sibling names are unique (case-insensitive collation) and deleted names can be reused. Prefix `df`.
 */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE document_folders (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        parentId BIGINT UNSIGNED NULL,
        parentKey BIGINT UNSIGNED GENERATED ALWAYS AS (IFNULL(parentId, 0)) STORED,
        name VARCHAR(100) NOT NULL,
        description VARCHAR(300) NULL,
        systemKey VARCHAR(30) NULL,
        accessMode VARCHAR(15) NOT NULL DEFAULT 'COMMITTEE_ONLY',
        roleKeys JSON NULL,
        depth TINYINT UNSIGNED NOT NULL DEFAULT 1,
        sortOrder SMALLINT UNSIGNED NOT NULL DEFAULT 0,
        legalHold TINYINT(1) NOT NULL DEFAULT 0,
        legalHoldReason VARCHAR(300) NULL,
        legalHoldAt DATETIME(3) NULL,
        legalHoldBy BIGINT UNSIGNED NULL,
        activeKey TINYINT UNSIGNED GENERATED ALWAYS AS (IF(deletedAt IS NULL, 1, NULL)) STORED,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        deletedAt DATETIME(3) NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_df_name (societyId, parentKey, name, activeKey),
        UNIQUE KEY uq_df_system (societyId, systemKey),
        KEY ix_df_parent (societyId, parentId, sortOrder),
        CONSTRAINT fk_df_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_df_parent FOREIGN KEY (parentId) REFERENCES document_folders (id) ON DELETE RESTRICT,
        CONSTRAINT fk_df_hold_by FOREIGN KEY (legalHoldBy) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT fk_df_created_by FOREIGN KEY (createdBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_df_updated_by FOREIGN KEY (updatedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT ck_df_system CHECK (systemKey IS NULL OR systemKey IN ('BYLAWS','MEETINGS','MINUTES_GENERAL','MINUTES_COMMITTEE','FINANCE','AUDIT_REPORTS','INSURANCE','CONTRACTS','LICENCES','NOTICES','COMPLIANCE','GENERAL')),
        CONSTRAINT ck_df_mode CHECK (accessMode IN ('COMMITTEE_ONLY','ROLES','ALL_MEMBERS','OWNERS_ONLY')),
        CONSTRAINT ck_df_roles CHECK ((accessMode = 'ROLES') = (roleKeys IS NOT NULL AND JSON_LENGTH(roleKeys) BETWEEN 1 AND 10)),
        CONSTRAINT ck_df_depth CHECK (depth BETWEEN 1 AND 4),
        CONSTRAINT ck_df_root CHECK ((parentId IS NULL) = (depth = 1)),
        CONSTRAINT ck_df_name CHECK (CHAR_LENGTH(TRIM(name)) >= 1 AND LOCATE('/', name) = 0 AND LOCATE(CHAR(92 USING utf8mb4), name) = 0),
        CONSTRAINT ck_df_hold CHECK (legalHold = 0 OR legalHoldReason IS NOT NULL)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS document_folders');
  },
};
