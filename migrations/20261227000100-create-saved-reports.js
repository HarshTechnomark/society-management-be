'use strict';
/**
 * Module 24 (section 7.1): `saved_reports`, a report setup (filters as presets, optional column picker and sort) saved by a member,
 * PRIVATE or SHARED with 1–10 role keys. Not paranoid: a delete is real and audited with the full record. Prefix `sr`.
 */
module.exports = {
  async up(qi) {
    await qi.sequelize.query(`
      CREATE TABLE saved_reports (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        societyId BIGINT UNSIGNED NOT NULL,
        ownerUserId BIGINT UNSIGNED NOT NULL,
        name VARCHAR(80) NOT NULL,
        reportKey VARCHAR(60) NOT NULL,
        reportVersion SMALLINT UNSIGNED NOT NULL,
        paramsJson JSON NOT NULL,
        columnsJson JSON NULL,
        sortBy VARCHAR(40) NULL,
        sortDir VARCHAR(4) NOT NULL DEFAULT 'DESC',
        visibility VARCHAR(10) NOT NULL DEFAULT 'PRIVATE',
        sharedRoleKeysJson JSON NULL,
        lastRunAt DATETIME(3) NULL,
        version INT UNSIGNED NOT NULL DEFAULT 1,
        createdBy BIGINT UNSIGNED NULL,
        updatedBy BIGINT UNSIGNED NULL,
        createdAt DATETIME(3) NOT NULL,
        updatedAt DATETIME(3) NOT NULL,
        PRIMARY KEY (id),
        UNIQUE KEY uq_saved_reports_owner_name (societyId, ownerUserId, name),
        KEY ix_saved_reports_society_key (societyId, reportKey),
        KEY ix_saved_reports_visibility (societyId, visibility),
        KEY ix_saved_reports_owner (ownerUserId),
        CONSTRAINT fk_saved_reports_society FOREIGN KEY (societyId) REFERENCES societies (id) ON DELETE RESTRICT,
        CONSTRAINT fk_saved_reports_owner FOREIGN KEY (ownerUserId) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT fk_saved_reports_created_by FOREIGN KEY (createdBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT fk_saved_reports_updated_by FOREIGN KEY (updatedBy) REFERENCES users (id) ON DELETE SET NULL,
        CONSTRAINT ck_saved_reports_sort_dir CHECK (sortDir IN ('ASC','DESC')),
        CONSTRAINT ck_saved_reports_visibility CHECK (visibility IN ('PRIVATE','SHARED')),
        CONSTRAINT ck_saved_reports_shared CHECK ((visibility = 'PRIVATE' AND sharedRoleKeysJson IS NULL) OR (visibility = 'SHARED' AND sharedRoleKeysJson IS NOT NULL)),
        CONSTRAINT ck_saved_reports_params CHECK (JSON_VALID(paramsJson))
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci`);
  },
  async down(qi) {
    await qi.sequelize.query('DROP TABLE IF EXISTS saved_reports');
  },
};
